"use client";

import RfqSubmissionTimingControl, { submissionTimingPayload, submissionTimingLabel, validateSubmissionTiming, type RfqSubmissionTiming } from "./RfqSubmissionTimingControl";

import React, { useEffect, useRef, useState } from "react";
import RequirementPicker, { goods } from "./RequirementPicker";
import Link from "next/link";
import { fetchApi } from "@/lib/api";
import { prioritizeExisting, type SponsorMatch } from "@/lib/sponsorship-policy";
import { PromotionBadge } from "@/components/sponsorship/PromotionBadge";
import VendorInviteLinksPanel from "@/components/procurement/VendorInviteLinksPanel";
import { isRfqSubmissionOpen } from "@/lib/rfq-history";
import {
  parseBulkTextRequirements,
  parseCsvRequirements,
  type ParsedRequirementRow,
} from "@/lib/requirement-intake";

export interface RequirementLineInput {
  id?: string;
  material_id: string | null;
  service_id?: string | null;
  service_category_id?: string | null;
  category_id?: string | null;
  subcategory_id?: string | null;
  requirement_kind?: "equipment_purchase" | "spare_part" | "material" | "service" | "equipment" | "labour";
  material_name: string;
  subcategory_name: string;
  quantity: number;
  unit: string;
  duration_text?: string;
  capacity_or_workers?: string;
  size_dimensions?: string;
  grade_type?: string;
  spec_notes: string;
  search_query: string;
  search_results: any[];
  is_searching: boolean;
  // Optional catalogue product selection (additive)
  brand_id?: string | null;
  product_id?: string | null;
  product_variant_id?: string | null;
  orderable_variant_id?: string | null;
  selected_product_label?: string | null;
  selected_variant_label?: string | null;
  verification_status?: string | null;
}

interface SelectedVendorPrefill {
  id: string;
  name: string;
}

// Recipient discovery is deliberately ID-based; free-text product/name search is not a mapping.
async function fetchRecipientPages(fetcher: typeof fetchApi, filter = ""): Promise<SelectedVendorPrefill[]> {
  const byId = new Map<string, SelectedVendorPrefill>();
  let pages = 1;
  const getPage = async (page: number) => {
    const result: any = await fetcher(`/vendors?limit=100&page=${page}${filter ? "&" + filter : ""}`);
    if (!Array.isArray(result?.items) || !Number.isInteger(result.pages) || result.pages < 0 ||
        (result.page !== undefined && result.page !== page)) {
      throw new Error("Vendor directory returned an incomplete page. Try again.");
    }
    return result;
  };
  const collect = (result: any) => {
    pages = Math.max(pages, result.pages);
    for (const item of result.items) {
      if (item?.id && !byId.has(item.id)) byId.set(item.id, { id: item.id, name: item.name || "Vendor" });
    }
  };
  collect(await getPage(1));
  // Bounded concurrency: preserve page order and fail the entire selection on any missing page.
  for (let page = 2; page <= pages;) {
    const length = Math.min(4, pages - page + 1);
    const batch = Array.from({ length }, (_, i) => getPage(page + i));
    for (const result of await Promise.all(batch)) collect(result);
    page += length;
  }
  return Array.from(byId.values());
}

async function fetchMatchingRecipients(fetcher: typeof fetchApi, lines: RequirementLineInput[]) {
  const filters = new Set<string>();
  let unmapped = 0;
  for (const line of lines) {
    if (line.material_id) filters.add("material_id=" + encodeURIComponent(line.material_id));
    else if (line.service_id) filters.add("service_id=" + encodeURIComponent(line.service_id));
    else unmapped++;
  }
  const byId = new Map<string, SelectedVendorPrefill>();
  const uniqueFilters = Array.from(filters);
  for (let i = 0; i < uniqueFilters.length; i += 2) {
    const batches = await Promise.all(uniqueFilters.slice(i, i + 2).map(filter => fetchRecipientPages(fetcher, filter)));
    for (const batch of batches) for (const vendor of batch) byId.set(vendor.id, vendor);
  }
  return { vendors: Array.from(byId.values()), unmapped };
}

interface ProjectOption {
  id: string;
  name: string;
  project_code: string;
  site_address: string;
}

interface RequirementFormViewProps {
  mode: "create" | "view";
  token?: string;
  projects?: ProjectOption[];
  requirementData?: any;
  initialProjectId?: string;
  initialDeliveryAddress?: string;
  initialTitle?: string;
  initialItems?: RequirementLineInput[];
  initialEligibilityMode?: "invite_only" | "all_eligible";
  initialVendorIds?: SelectedVendorPrefill[];
  onClose?: () => void;
  onSubmitted?: (res: any) => void;
  onProjectCreated?: (proj: any) => void;
}

const DEFAULT_ROW: RequirementLineInput = {
  material_id: null,
  service_id: null,
  service_category_id: null,
  requirement_kind: "material",
  material_name: "",
  subcategory_name: "General",
  quantity: 1,
  unit: "",
  duration_text: "",
  capacity_or_workers: "",
  size_dimensions: "",
  grade_type: "",
  spec_notes: "",
  search_query: "",
  search_results: [],
  is_searching: false,
};

export default function RequirementFormView({
  mode,
  token = "",
  projects = [],
  requirementData,
  initialProjectId = "",
  initialDeliveryAddress = "",
  initialTitle = "",
  initialItems,
  initialEligibilityMode = "invite_only",
  initialVendorIds = [],
  onClose,
  onSubmitted,
  onProjectCreated,
}: RequirementFormViewProps) {
  const isView = mode === "view";
  const [selectedVendors, setSelectedVendors] = useState<SelectedVendorPrefill[]>(initialVendorIds);

  // Form states (populated from requirementData when mode === 'view')
  const [reqProjectId, setReqProjectId] = useState<string>(
    isView ? requirementData?.project_id || "" : initialProjectId
  );
  const [reqTitle, setReqTitle] = useState<string>(
    isView ? requirementData?.title || "" : initialTitle
  );
  const [reqDeliveryAddress, setReqDeliveryAddress] = useState<string>(
    isView ? requirementData?.delivery_address || "" : initialDeliveryAddress
  );
  const [reqDeliveryDate, setReqDeliveryDate] = useState<string>(
    isView && requirementData?.delivery_date
      ? String(requirementData.delivery_date).split("T")[0]
      : ""
  );
  const [rfqSubmissionMode, setRfqSubmissionMode] = useState<RfqSubmissionTiming>("24");
  const [rfqCustomClosing, setRfqCustomClosing] = useState("");
  const [reqInstructions, setReqInstructions] = useState<string>(
    isView ? requirementData?.instructions || "" : ""
  );

  // Builder identification snapshot (Step: post-requirement builder ID).
  // Editable per requirement; defaults from the logged-in account, never written back.
  const [builderContactName, setBuilderContactName] = useState<string>("");
  const [builderContactPhone, setBuilderContactPhone] = useState<string>("");
  const contactTouchedRef = useRef({ name: false, phone: false });

  useEffect(() => {
    if (isView) return;
    try {
      const raw = localStorage.getItem("nb_user");
      if (!raw) return;
      const u = JSON.parse(raw);
      setBuilderContactName((n) => n || u.full_name || u.name || u.org_name || "");
      setBuilderContactPhone((p) => p || u.phone || "");
    } catch {
      /* absent/malformed stored session: leave for manual entry; server defaults from account */
    }
  }, [isView]);

  useEffect(() => {
    if (isView || !token) return;
    let cancelled = false;

    fetchApi<any>("/builders/me", {
      headers: { Authorization: `Bearer ${token}` },
    })
      .then((profile) => {
        if (cancelled || !profile) return;

        setBuilderContactName((current) => {
          if (contactTouchedRef.current.name) return current;
          const profileName = String(profile.contact_person || "").trim();
          return profileName || current;
        });

        setBuilderContactPhone((current) => {
          if (contactTouchedRef.current.phone) return current;
          const profilePhone = String(profile.business_phone || "").trim();
          return profilePhone || current;
        });
      })
      .catch(() => undefined);

    return () => {
      cancelled = true;
    };
  }, [isView, token]);
  const eligibilityMode = isView && requirementData?.eligibility_mode === "all_eligible" ? "all_eligible" : "invite_only";
  const eligibilityLocation = isView ? requirementData?.eligibility_location || "" : "";
  const directVendorFlow = !isView && initialVendorIds.length > 0;
  type RecipientMode = "matching" | "favourites" | "all";
  const [recipientMode, setRecipientMode] = useState<RecipientMode>(initialEligibilityMode === "all_eligible" ? "all" : "matching");
  const [allVendorsConfirmed, setAllVendorsConfirmed] = useState(false);
  const [linkOnly, setLinkOnly] = useState(false);
  const [recipientLoading, setRecipientLoading] = useState(false);
  const [recipientNotice, setRecipientNotice] = useState<string | null>(null);
  const [sponsoredMatches, setSponsoredMatches] = useState<Record<string,SponsorMatch>>({});
  const [loadedMappingKey, setLoadedMappingKey] = useState<string | null>(null);
  const recipientRequest = useRef(0);
  const changeRecipientMode = (next: RecipientMode) => {
    recipientRequest.current++;
    setRecipientMode(next);
    setSponsoredMatches({});
    setSelectedVendors([]);
    setRecipientNotice(null);
    setRecipientLoading(false);
    setLoadedMappingKey(null);
    setAllVendorsConfirmed(false);
    setLinkOnly(false);
  };

  const loadRecipients = async () => {
    const request = ++recipientRequest.current;
    const mode = recipientMode;
    const requestedMappingKey = mappingKey;
    setSponsoredMatches({});
    setSelectedVendors([]);
    setLoadedMappingKey(null);
    setAllVendorsConfirmed(false);
    setRecipientLoading(true);
    setRecipientNotice(null);
    try {
      let vendors: SelectedVendorPrefill[];
      let notice: string;
      if (mode === "matching") {
        const result = await fetchMatchingRecipients(fetchApi, reqItems);
        vendors = result.vendors;
        notice = `Found ${vendors.length} mapped vendor(s) across all selected line items.${result.unmapped ? ` ${result.unmapped} custom/unmapped line(s) could not be matched.` : ""}`;
      } else if (mode === "favourites") {
        const tok = token || (typeof window !== "undefined" ? localStorage.getItem("nb_token") || "" : "");
        if (!tok) throw new Error("Sign in as a builder to load favourite vendors.");
        const result: any = await fetchApi("/builder/favourites", { headers: { Authorization: `Bearer ${tok}` } });
        const byId = new Map<string, SelectedVendorPrefill>();
        if (!Array.isArray(result?.items)) throw new Error("Favourite list was unavailable.");
        for (const it of result.items) {
          if (it?.vendor_id && it.is_favourite !== false) byId.set(it.vendor_id, { id: it.vendor_id, name: it.vendor_name || "Vendor" });
        }
        vendors = Array.from(byId.values());
        notice = `Found ${vendors.length} favourite vendor(s).`;
      } else {
        vendors = await fetchRecipientPages(fetchApi);
        notice = `Found ${vendors.length} active public directory vendor(s).`;
      }
      if (request !== recipientRequest.current) return;
      setSelectedVendors(vendors);
      if (mode === "matching") {
        setLoadedMappingKey(requestedMappingKey);
        // Independent read-only recommendation; no new recipients or notifications.
        // A delayed result cannot resurrect a removed vendor or change another mode.
        const targets = reqItems.flatMap(it=>it.material_id?[{kind:'material',id:it.material_id}]:it.service_id?[{kind:'service',id:it.service_id}]:[]);
        if(token && targets.length && targets.length<=60) {
          fetchApi<{enabled:boolean;matches:SponsorMatch[]}>("/sponsorship/matches",{method:"POST",headers:{Authorization:`Bearer ${token}`},body:JSON.stringify({targets})})
            .then(result=>{if(request!==recipientRequest.current||!result.enabled||!Array.isArray(result.matches))return;
              const mapped:Record<string,SponsorMatch>={};for(const match of result.matches)mapped[match.vendor_id]=match;
              setSponsoredMatches(mapped);setSelectedVendors(previous=>prioritizeExisting(previous,result.matches));
            }).catch(()=>{});
        }
      }
      setRecipientNotice(notice + (vendors.length ? " Review the recipient list before sending." : " No invitations will be sent. Choose another recipient mode or create a shareable RFQ link only."));
    } catch (e: any) {
      if (request === recipientRequest.current) setRecipientNotice(e?.message || "Could not load recipient list.");
    } finally {
      if (request === recipientRequest.current) setRecipientLoading(false);
    }
  };
  const [categories, setCategories] = useState<any[]>([]);

  const [serviceCategories, setServiceCategories] = useState<any[]>([]);

  useEffect(() => {
    if (!isView) {
      fetchApi<any[]>("/catalogue/categories").then(setCategories).catch(() => setCategories([]));
      fetchApi<any[]>("/services/categories")
        .then((cats) => {
          if (Array.isArray(cats)) setServiceCategories(cats);
        })
        .catch(() => undefined);
    }
  }, [isView]);
  const [reqItems, setReqItems] = useState<RequirementLineInput[]>(() => {
    if (isView && Array.isArray(requirementData?.items) && requirementData.items.length > 0) {
      return requirementData.items.map((it: any) => ({
        id: it.id,
        material_id: it.material_id || null,
        service_id: it.service_id || null,
        service_category_id: it.service_category_id || null,
        requirement_kind: it.requirement_kind || "material",
        material_name: it.material_name || "",
        subcategory_name: it.subcategory_name || "General",
        quantity: Number(it.quantity) || 1,
        unit: it.unit || "Unit",
        duration_text: it.duration_text || "",
        capacity_or_workers: it.capacity_or_workers || "",
        spec_notes: it.spec_notes || "",
        search_query: it.material_name || "",
        search_results: [],
        is_searching: false,
      }));
    }
    if (initialItems && initialItems.length > 0) return initialItems.map((row,i)=>({...row,id:row.id || "prefill-"+i}));
    return [{ ...DEFAULT_ROW, id:"first" }];
  });

  const mappingKey = JSON.stringify(reqItems.map((line) => [line.material_id, line.service_id, line.material_name]));
  const previousMappingKey = useRef(mappingKey);
  useEffect(() => {
    if (previousMappingKey.current === mappingKey) return;
    previousMappingKey.current = mappingKey;
    setAllVendorsConfirmed(false);
    if (!directVendorFlow && recipientMode === "matching") {
      recipientRequest.current++;
      setSponsoredMatches({});
      setSelectedVendors([]);
      setLoadedMappingKey(null);
      setRecipientLoading(false);
      setRecipientNotice("Line items changed. Find matching vendors again.");
    }
  }, [mappingKey, directVendorFlow, recipientMode]);
  useEffect(() => { setAllVendorsConfirmed(false); }, [reqTitle, reqDeliveryAddress, reqDeliveryDate, reqInstructions, rfqSubmissionMode, rfqCustomClosing]);

  const [createReqError, setCreateReqError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [reviewStep, setReviewStep] = useState<boolean>(false);
  const [isCreatingReq, setIsCreatingReq] = useState<boolean>(false);
  const creationLock = useRef(false);
  const [submissionStage, setSubmissionStage] = useState("Saving requirement and RFQ…");
  const [retryingInvite, setRetryingInvite] = useState<boolean>(false);
  const [directInviteRetry, setDirectInviteRetry] = useState<{
    res: any;
    rfqId: string;
    vendorIds: string[];
  } | null>(null);
  const [showBulkPanel, setShowBulkPanel] = useState<boolean>(false);
  const [bulkText, setBulkText] = useState<string>("");
  const [bulkNotice, setBulkNotice] = useState<string | null>(null);
  const [isApplyingBulk, setIsApplyingBulk] = useState<boolean>(false);

  useEffect(() => {
    if (!isView && initialItems && initialItems.length > 0) {
      setReqItems(initialItems);
    }
  }, [isView, initialItems]);

  useEffect(() => {
    if (!isView && initialTitle) setReqTitle(initialTitle);
  }, [isView, initialTitle]);

  useEffect(() => {
    if (!isView && initialProjectId && !reqProjectId) setReqProjectId(initialProjectId);
  }, [isView, initialProjectId, reqProjectId]);

  useEffect(() => {
    if (!isView && initialDeliveryAddress && !reqDeliveryAddress) setReqDeliveryAddress(initialDeliveryAddress);
  }, [isView, initialDeliveryAddress, reqDeliveryAddress]);

  const applyParsedRows = async (rows: ParsedRequirementRow[], sourceLabel: string) => {
    if (rows.length === 0) {
      setBulkNotice("No valid material rows detected. Check formatting and try again.");
      return;
    }
    setIsApplyingBulk(true);
    setBulkNotice(null);
    try {
      const enriched: RequirementLineInput[] = await Promise.all(
        rows.map(async (row) => {
          let materialId: string | null = null;
          let subcategoryName = row.subcategory_name || "General";
          try {
            const matchRes: any = await fetchApi(
              `/catalogue/materials?q=${encodeURIComponent(row.material_name)}&limit=1`
            );
            const first = matchRes?.items?.[0];
            if (first?.id && matchRes.total === 1 && first.name.toLowerCase() === row.material_name.toLowerCase()) {
              materialId = first.id;
              if (subcategoryName === "General" && first.subcategory_name) {
                subcategoryName = first.subcategory_name;
              }
            }
          } catch {
            // Fall back to custom free-text material line if catalogue lookup misses
          }
          return {
            id: crypto.randomUUID(),
            material_id: materialId,
            material_name: row.material_name,
            subcategory_name: subcategoryName,
            quantity: row.quantity,
            unit: row.unit,
            spec_notes: row.spec_notes,
            search_query: row.material_name,
            search_results: [],
            is_searching: false,
          };
        })
      );

      setReqItems((prev) => {
        const hasOnlyEmptyDefault =
          prev.length === 1 && !prev[0].material_name.trim() && !prev[0].search_query.trim();
        return hasOnlyEmptyDefault ? enriched : [...prev, ...enriched];
      });
      setBulkText("");
      setShowBulkPanel(false);
      setBulkNotice(`Imported ${enriched.length} line item(s) via ${sourceLabel}. Review quantities/units below before submitting.`);
    } finally {
      setIsApplyingBulk(false);
    }
  };

  const handleBulkPasteImport = async () => {
    const parsed = parseBulkTextRequirements(bulkText);
    await applyParsedRows(parsed, "Bulk Paste");
  };

  const handleCsvFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const text = await file.text();
    const parsed = parseCsvRequirements(text);
    await applyParsedRows(parsed, `CSV (${file.name})`);
    e.target.value = "";
  };

  const handleDownloadSampleCsv = () => {
    const sample = [
      "material_name,quantity,unit,subcategory,spec_notes",
      "UltraTech Cement 53 Grade OPC,100,Bags,Cement & Aggregates,IS 12269 Grade 53",
      "Fe550D TMT Steel 12mm,5,Tonnes,Steel & Structural,With manufacturer test cert",
      "Solid Concrete Block 6 inch,500,Nos,Bricks Blocks & Masonry,Load bearing",
    ].join("\n");
    const blob = new Blob([sample], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "connect-and-build-requirement-template.csv";
    a.click();
    URL.revokeObjectURL(url);
  };

  // Quick inline Create Project inside Post Requirement
  const [showQuickProject, setShowQuickProject] = useState<boolean>(false);
  const [quickProjName, setQuickProjName] = useState<string>("");
  const [quickProjAddr, setQuickProjAddr] = useState<string>("");
  const [quickProjTown, setQuickProjTown] = useState<string>("Nagercoil");
  const [quickProjPin, setQuickProjPin] = useState<string>("629001");
  const [isCreatingProj, setIsCreatingProj] = useState<boolean>(false);

  const addRequirementRow = (kind: "material" | "service" = "material") => {
    setReqItems([
      ...reqItems,
      {
        ...DEFAULT_ROW,
        requirement_kind: kind,
        quantity: 1,
        unit: kind === "material" ? "" : "Day",
        id: crypto.randomUUID(),
      },
    ]);
  };

  const removeRequirementRow = (index: number) => {
    if (reqItems.length <= 1) return;
    setReqItems(reqItems.filter((_, i) => i !== index));
  };

  const handleQuickCreateProject = async () => {
    if (!quickProjName.trim() || !quickProjAddr.trim()) {
      setCreateReqError("Project Name and Site Address are required to create a project.");
      return;
    }
    setCreateReqError(null);
    setIsCreatingProj(true);
    try {
      const res: any = await fetchApi("/projects", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          name: quickProjName.trim(),
          site_address: quickProjAddr.trim(),
          town: quickProjTown,
          pincode: quickProjPin,
          // No budget was entered in this quick form. Let the server use its default.
        }),
      });
      const createdProj: ProjectOption = {
        id: res.id,
        name: res.name,
        project_code: res.project_code,
        site_address: quickProjAddr.trim(),
      };
      setReqProjectId(createdProj.id);
      setReqDeliveryAddress(createdProj.site_address);
      setShowQuickProject(false);
      setQuickProjName("");
      setQuickProjAddr("");
      onProjectCreated?.(createdProj);
    } catch (err: any) {
      setCreateReqError(err.message || "Failed to create project.");
    } finally {
      setIsCreatingProj(false);
    }
  };

  const inviteSelectedVendors = async (rfqId: string, vendorIds: string[], autoMatch = false) => {
    const res = await fetchApi<any>(`/procurement/rfqs/${encodeURIComponent(rfqId)}/invite-links`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        vendor_ids: vendorIds,
        auto_match: autoMatch ? true : false, // auto_match: false by default
      }),
    });

    const invitedVendors = Array.isArray(res?.invited_vendors) ? res.invited_vendors : [];
    const invitedIds = new Set(
      invitedVendors.map((vendor: any) => String(vendor.vendor_id || vendor.id || ""))
    );
    const missingVendorIds = vendorIds.filter((vendorId) => !invitedIds.has(String(vendorId)));

    if (missingVendorIds.length > 0) {
      const error = new Error("Selected vendor invitation was not confirmed.");
      (error as any).missingVendorIds = missingVendorIds;
      throw error;
    }

    return res;
  };

  const retryDirectInvites = async () => {
    const pending = directInviteRetry;
    if (!pending || retryingInvite) return;

    setRetryingInvite(true);
    setCreateReqError(null);
    try {
      await inviteSelectedVendors(pending.rfqId, pending.vendorIds);
      const createdRes = pending.res;
      setDirectInviteRetry(null);
      onSubmitted?.(createdRes);
    } catch (err: any) {
      setCreateReqError(
        `Vendor invitation retry failed: ${err?.message || "Invitation failed."} The existing RFQ and selected vendors were preserved.`
      );
    } finally {
      setRetryingInvite(false);
    }
  };

  const handleCreateRequirement = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isView || creationLock.current) return;
    if (directInviteRetry) {
      setCreateReqError("Use Retry Vendor Invitation to preserve the created RFQ, or start a new requirement after leaving this screen.");
      return;
    }
    setCreateReqError(null);

    const errors: Record<string, string> = {};
    if (!reqTitle.trim()) errors.title = "Enter a short requirement title.";
    if (!reqDeliveryAddress.trim()) errors.delivery_address = "Enter the site delivery address.";
    if (!reqDeliveryDate) {
      errors.delivery_date = "Choose the required delivery date.";
    } else if (reqDeliveryDate < todayInputValue()) {
      errors.delivery_date = "Delivery date cannot be in the past.";
    }
    try {
      validateSubmissionTiming(rfqSubmissionMode, rfqCustomClosing, reqDeliveryDate);
    } catch (err) {
      errors.submission_timing = err instanceof Error ? err.message : "Choose a valid quotation closing time.";
    }
    if (reqItems.length === 0) {
      setCreateReqError("Add at least one material or service line item.");
      return;
    }
    reqItems.forEach((it, i) => {
      if (!it.material_name.trim()) errors[`item_${i}_name`] = "Enter or select a material/service name.";
      if (!Number.isFinite(Number(it.quantity)) || Number(it.quantity) <= 0 || !Number.isInteger(Number(it.quantity))) {
        errors[`item_${i}_quantity`] = "Quantity must be a whole number greater than zero.";
      }
      if (/\btiles?\b/i.test(it.material_name) && /bags?/i.test(it.unit)) errors[`item_${i}_unit`] = "Check the tile unit. Use pieces, boxes or an area unit.";
      if (!it.unit.trim()) errors[`item_${i}_unit`] = "Select a unit.";
    });
    setFieldErrors(errors);
    if (Object.keys(errors).length > 0) {
      setReviewStep(false);
      setCreateReqError("Please fix the highlighted fields before continuing.");
      return;
    }
    if (!directVendorFlow && !linkOnly) {
      if (recipientLoading) {
        setCreateReqError("Wait for recipient discovery to finish.");
        return;
      }
      if (recipientMode === "all" && !allVendorsConfirmed) {
        setCreateReqError("Please confirm sending this RFQ to all eligible vendors before creating the requirement.");
        return;
      }
      if (recipientMode === "matching" && loadedMappingKey !== mappingKey) {
        setCreateReqError("Find matching vendors for the current line items first.");
        return;
      }
      if (selectedVendors.length === 0) {
        setCreateReqError("Select at least one vendor recipient before creating the requirement. No vendors were auto-sent.");
        return;
      }
    }
    if (!reviewStep) {
      setReviewStep(true);
      return;
    }
    creationLock.current = true;
    setSubmissionStage("Saving requirement and RFQ…");
    setIsCreatingReq(true);
    try {
      const payload = {
        project_id: reqProjectId ? reqProjectId.trim() : null,
        title: reqTitle.trim(),
        delivery_address: reqDeliveryAddress.trim(),
        delivery_date: reqDeliveryDate || null,
        ...submissionTimingPayload(rfqSubmissionMode, rfqCustomClosing),
        instructions: reqInstructions.trim() || null,
        contact_name: builderContactName.trim() || undefined,
        contact_phone: builderContactPhone.trim() || undefined,
        eligibility_mode: eligibilityMode,
        eligibility_location: eligibilityLocation.trim() || null,
        items: reqItems.map((it) => {
          const specParts = [
            it.size_dimensions?.trim() ? `Size/Dimensions: ${it.size_dimensions.trim()}` : "",
            it.grade_type?.trim() ? `Grade/Type: ${it.grade_type.trim()}` : "",
            it.spec_notes.trim(),
          ].filter(Boolean);
          return {
            material_id: it.material_id || null,
            category_id: it.category_id || null, subcategory_id: it.subcategory_id || null,
            service_id: it.service_id || null,
            service_category_id: it.service_category_id || null,
            requirement_kind: it.requirement_kind || (it.service_id ? "service" : "material"),
            material_name: it.material_name.trim(),
            subcategory_name: it.subcategory_name.trim() || "General",
            quantity: Number(it.quantity),
            unit: it.unit.trim(),
            duration_text: it.duration_text?.trim() || null,
            capacity_or_workers: it.capacity_or_workers?.trim() || null,
            spec_notes: specParts.join(" | ") || null,
            brand_id: it.brand_id || null,
            product_id: it.product_id || null,
            product_variant_id: it.product_variant_id || null,
            orderable_variant_id: it.orderable_variant_id || null,
            selected_product_label: it.selected_product_label || null,
            selected_variant_label: it.selected_variant_label || null,
          };
        }),
      };

      const res: any = await fetchApi("/procurement/requirements", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify(payload),
      });

      const directVendorIds = selectedVendors.map((v) => v.id);
      if (linkOnly && !directVendorFlow) directVendorIds.length = 0;
      if (eligibilityMode === "invite_only" && directVendorIds.length > 0) {
        if (!res?.rfq_id) {
          throw new Error("Requirement was created, but the RFQ is not available for vendor invitations.");
        }

        try {
          setSubmissionStage("RFQ saved. Creating supplier invitations…");
          await inviteSelectedVendors(res.rfq_id, directVendorIds);
        } catch (inviteErr: any) {
          const message = inviteErr?.message || "Vendor invitation failed.";
          setDirectInviteRetry({
            res,
            rfqId: res.rfq_id,
            vendorIds: directVendorIds,
          });
          setCreateReqError(
            `Requirement and RFQ were created, but vendor invitation failed: ${message} Retry the invitation without creating a new requirement.`
          );
          return;
        }
      }

      onSubmitted?.(res);
    } catch (err: any) {
      setCreateReqError(err.message || "Failed to create requirement.");
    } finally {
      creationLock.current = false;
      setIsCreatingReq(false);
    }
  };

  const selectedProjectObj = projects.find((p) => p.id === reqProjectId);
  function todayInputValue() {
    const now = new Date();
    const y = now.getFullYear();
    const m = String(now.getMonth() + 1).padStart(2, "0");
    const d = String(now.getDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
  }
  const displayProjectLabel = isView
    ? requirementData?.project_code
      ? `[${requirementData.project_code}] ${requirementData.project_name || ""}`
      : requirementData?.project_name || "(No Project • Direct Quick Requirement)"
    : "";
  const displayProjectCode = isView
    ? requirementData?.project_code || ""
    : selectedProjectObj?.project_code || "";

  return (
    <div className="bg-white border-4 border-[#2C2624] shadow-[4px_4px_0px_#2C2624] w-full p-6 sm:p-8 space-y-6">
      {/* Header matching Screenshot 2 */}
      <div className="flex justify-between items-center border-b-3 border-[#2C2624] pb-3">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <span className="bg-[#B94D24] text-white font-black uppercase text-[10px] px-2 py-0.5 border border-[#2C2624]">
              {isView
                ? requirementData?.requirement_code || requirementData?.id || "REQUIREMENT"
                : "NEW REQUIREMENT"}
            </span>
            {isView && requirementData?.rfq_number && (
              <span className="bg-[#2C2624] text-white font-mono font-black uppercase text-[10px] px-2 py-0.5">
                {requirementData.rfq_number}
              </span>
            )}
            {isView && requirementData?.source && (
              <span className="bg-white text-[#2C2624] font-black uppercase text-[10px] px-2 py-0.5 border border-[#2C2624]">
                SOURCE: {requirementData.source}
              </span>
            )}
          </div>
          <h2 className="text-xl sm:text-2xl font-black uppercase tracking-tight mt-1 text-[#2C2624]">
            {isView ? "Purchase Requirement Details" : "Post Requirement"}
          </h2>
        </div>
        {onClose && (
          <button
            type="button"
            onClick={onClose}
            className="text-xs font-black uppercase px-2 py-1 bg-white border-2 border-[#2C2624] hover:bg-[#B94D24]"
          >
            [CLOSE]
          </button>
        )}
      </div>

      {createReqError && (
        <div className="p-3 bg-white border-2 border-[#2C2624] text-xs font-black uppercase text-[#2C2624] space-y-3">
          <div>
            <span className="bg-[#B94D24] text-white px-1.5 py-0.5 mr-1">ERROR</span>
            {createReqError}
          </div>
          {directInviteRetry && (
            <button
              type="button"
              onClick={retryDirectInvites}
              disabled={retryingInvite || isCreatingReq}
              className="px-4 py-2 bg-[#B94D24] text-white font-black uppercase text-[11px] border-2 border-[#2C2624] shadow-[2px_2px_0px_#2C2624] hover:translate-x-[1px] hover:translate-y-[1px] hover:shadow-none disabled:opacity-60"
            >
              {retryingInvite ? "Retrying Invitation..." : "Retry Vendor Invitation"}
            </button>
          )}
        </div>
      )}

      {!isView && (
        <p className="text-xs font-bold text-[#2C2624]/80">
          Fields marked <span className="text-[#B94D24] font-black">*</span> are mandatory. <span>* Required field</span>
        </p>
      )}

      <form onSubmit={handleCreateRequirement} className="space-y-6">
        {!isView && reviewStep ? (
          <div className="space-y-5">
            <div className="p-4 bg-[#FEF7EC] border-2 border-[#2C2624] space-y-3">
              <h3 className="text-sm font-black uppercase text-[#2C2624]">Review Your Requirement</h3>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                <div><span className="block text-[10px] font-black uppercase text-[#2C2624]/70">Title</span><span className="font-bold">{reqTitle}</span></div>
                <div><span className="block text-[10px] font-black uppercase text-[#2C2624]/70">Project</span><span className="font-bold">{selectedProjectObj ? `[${selectedProjectObj.project_code}] ${selectedProjectObj.name}` : "No project (direct requirement)"}</span></div>
                <div><span className="block text-[10px] font-black uppercase text-[#2C2624]/70">Delivery Address</span><span className="font-bold">{reqDeliveryAddress}</span></div>
                <div><span className="block text-[10px] font-black uppercase text-[#2C2624]/70">Required Delivery Date</span><span className="font-bold">{reqDeliveryDate}</span></div>
                <div><span className="block text-[10px] font-black uppercase text-[#2C2624]/70">Quotation submission window</span><span className="font-bold">{submissionTimingLabel(rfqSubmissionMode, rfqCustomClosing)}</span></div>
                <div><span className="block text-[10px] font-black uppercase text-[#2C2624]/70">Supplier Distribution</span><span className="font-bold">{linkOnly && !directVendorFlow ? "Shareable link only (no invitations)" : directVendorFlow ? "Direct supplier invitation" : recipientMode === "all" ? "All active public directory vendors" : recipientMode === "matching" ? "Matching vendors" : "Favourite vendors"}</span></div>
                <div><span className="block text-[10px] font-black uppercase text-[#2C2624]/70">Builder contact (internal)</span><span className="font-bold">{builderContactName.trim() || "Account default"}{builderContactPhone.trim() ? ` · ${builderContactPhone.trim()}` : ""}</span></div>
                {eligibilityMode === "all_eligible" && eligibilityLocation.trim() && <div><span className="block text-[10px] font-black uppercase text-[#2C2624]/70">Supplier town filter</span><span className="font-bold">{eligibilityLocation.trim()}</span></div>}
              </div>
              {eligibilityMode === "invite_only" && (
                <div className="text-xs">
                  <span className="block text-[10px] font-black uppercase text-[#2C2624]/70">Selected suppliers to invite</span>
                  {selectedVendors.length && !linkOnly ? (
                    <ul className="list-disc pl-5 mt-1 font-bold">{selectedVendors.map((v) => <li key={v.id}>{v.name} <span className="text-[10px] font-mono">({v.id})</span></li>)}</ul>
                  ) : <p className="font-bold">No supplier selected yet. This creates an RFQ; invite links can be generated afterwards.</p>}
                </div>
              )}
              {reqInstructions.trim() && (
                <div className="text-xs">
                  <span className="block text-[10px] font-black uppercase text-[#2C2624]/70">Instructions</span>
                  <span className="font-bold whitespace-pre-wrap">{reqInstructions}</span>
                </div>
              )}
            </div>
            <div className="space-y-3">
              {reqItems.map((it, idx) => (
                <div key={it.id || idx} className="p-3 bg-white border-2 border-[#2C2624] text-xs space-y-1">
                  <div className="font-black uppercase text-[#2C2624]">
                    Item #{idx + 1} — {it.material_name} ({it.quantity} {it.unit})
                  </div>
                  <div className="text-[11px] font-bold text-[#2C2624]/80">
                    Type: {it.requirement_kind || "material"}
                    {it.size_dimensions?.trim() ? ` • Size/Dimensions: ${it.size_dimensions.trim()}` : ""}
                    {it.grade_type?.trim() ? ` • Grade/Type: ${it.grade_type.trim()}` : ""}
                    {it.spec_notes.trim() ? ` • Notes: ${it.spec_notes.trim()}` : ""}
                  </div>
                  {(it.selected_product_label || it.selected_variant_label) && (
                    <div className="text-[11px] font-black">Selected catalogue product: {[it.selected_product_label, it.selected_variant_label].filter(Boolean).join(" · ")}</div>
                  )}
                </div>
              ))}
            </div>
            <div className="p-3 bg-[#FFE1C3] border-2 border-[#2C2624] text-xs font-bold text-[#2C2624]">
              Check the details above. Use <strong>Edit Requirement</strong> to make changes, or <strong>Confirm &amp; Submit Requirement</strong> to save it and generate the RFQ.
            </div>
          </div>
        ) : (
        <>
        {/* Project Selection & Title (Exact Screenshot 2 2-col layout) */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div>
            <div className="flex items-center justify-between mb-1">
              <label className="block text-xs font-black uppercase tracking-wider text-[#2C2624]">
                Assign to Project (Optional)
              </label>
              {!isView && (
                <button
                  type="button"
                  onClick={() => setShowQuickProject(!showQuickProject)}
                  className="text-[10px] font-black uppercase text-[#B94D24] hover:underline"
                >
                  {showQuickProject ? "Cancel New Project" : "+ Create New Project"}
                </button>
              )}
            </div>

            {isView ? (
              <div className="w-full bg-white border-3 border-[#2C2624] p-2.5 font-bold text-xs text-[#2C2624]">
                {displayProjectLabel}
              </div>
            ) : (
              <select
                value={reqProjectId}
                onChange={(e) => {
                  setReqProjectId(e.target.value);
                  const proj = projects.find((p) => p.id === e.target.value);
                  if (proj) setReqDeliveryAddress(proj.site_address);
                }}
                className="w-full bg-white border-3 border-[#2C2624] p-2.5 font-bold text-xs text-[#2C2624] focus:outline-none focus:border-[#B94D24]"
              >
                <option value="">(No Project • Direct Quick Requirement)</option>
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    [{p.project_code}] {p.name}
                  </option>
                ))}
              </select>
            )}

            {displayProjectCode ? (
              <div className="mt-1 text-[11px] font-black text-[#7D301A] bg-[#FFE1C3] p-1.5 border border-[#2C2624] flex items-center gap-1.5">
                <span>✓</span>
                <span>
                  Target Project ID: <strong>{displayProjectCode}</strong>
                </span>
              </div>
            ) : (
              <div className="mt-1 text-[11px] font-bold text-[#2C2624]">
                ℹ Direct requisition processed without creating a dedicated project.
              </div>
            )}

            {/* Quick Inline Project Creator */}
            {!isView && showQuickProject && (
              <div className="mt-3 p-3 bg-[#FEF7EC] border-2 border-[#2C2624] space-y-2.5">
                <div className="text-[11px] font-black uppercase text-[#2C2624]">
                  Quick Create Project
                </div>
                <input
                  type="text"
                  value={quickProjName}
                  onChange={(e) => setQuickProjName(e.target.value)}
                  placeholder="Project Name (e.g. Vadasery Villa)"
                  className="w-full bg-white border-2 border-[#2C2624] p-2 text-xs font-bold"
                />
                <input
                  type="text"
                  value={quickProjAddr}
                  onChange={(e) => setQuickProjAddr(e.target.value)}
                  placeholder="Site Address"
                  className="w-full bg-white border-2 border-[#2C2624] p-2 text-xs font-bold"
                />
                <div className="grid grid-cols-2 gap-2">
                  <input
                    type="text"
                    value={quickProjTown}
                    onChange={(e) => setQuickProjTown(e.target.value)}
                    placeholder="Town"
                    className="w-full bg-white border-2 border-[#2C2624] p-2 text-xs font-bold"
                  />
                  <input
                    type="text"
                    value={quickProjPin}
                    onChange={(e) => setQuickProjPin(e.target.value)}
                    placeholder="PIN"
                    className="w-full bg-white border-2 border-[#2C2624] p-2 text-xs font-bold"
                  />
                </div>
                <button
                  type="button"
                  disabled={isCreatingProj}
                  onClick={handleQuickCreateProject}
                  className="px-3 py-1.5 bg-[#B94D24] text-white font-black text-[11px] uppercase border-2 border-[#2C2624]"
                >
                  {isCreatingProj ? "Creating..." : "Save Project & Select"}
                </button>
              </div>
            )}
          </div>

          <div>
            <label className="block text-xs font-black uppercase tracking-wider mb-1 text-[#2C2624]">
              Requirement Title <span className="text-[#B94D24]">*</span>
            </label>
            <input
              type="text"
              readOnly={isView}
              value={reqTitle}
              onChange={(e) => {
                if (isView) return;
                setReqTitle(e.target.value);
                if (fieldErrors.title) setFieldErrors((prev) => ({ ...prev, title: "" }));
              }}
              placeholder="e.g. Foundation Concrete & Rebar Batch 1"
              required={!isView}
              className="w-full bg-white border-3 border-[#2C2624] p-2.5 font-bold text-xs text-[#2C2624] focus:outline-none focus:border-[#B94D24]"
            />
            {fieldErrors.title && <p className="mt-1 text-[11px] font-bold text-[#7D301A]">{fieldErrors.title}</p>}
          </div>
        </div>

        {!isView && (
          <div className="p-3 bg-[#FEF7EC] border-2 border-[#2C2624] space-y-3">
            <div className="text-[11px] font-black uppercase tracking-wider text-[#2C2624]">
              Your details for this requirement
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              <div>
                <label className="block text-[11px] font-black uppercase tracking-wider mb-1 text-[#2C2624]">
                  Builder Name
                </label>
                <input
                  type="text"
                  value={builderContactName}
                  onChange={(e) => {
                    contactTouchedRef.current.name = true;
                    setBuilderContactName(e.target.value);
                  }}
                  placeholder="Registered builder name"
                  className="w-full bg-white border-2 border-[#2C2624] p-2.5 font-bold text-xs text-[#2C2624] focus:outline-none focus:border-[#B94D24]"
                />
              </div>
              <div>
                <label className="block text-[11px] font-black uppercase tracking-wider mb-1 text-[#2C2624]">
                  Builder Phone Number
                </label>
                <input
                  type="tel"
                  value={builderContactPhone}
                  onChange={(e) => {
                    contactTouchedRef.current.phone = true;
                    setBuilderContactPhone(e.target.value);
                  }}
                  placeholder="Registered mobile number"
                  className="w-full bg-white border-2 border-[#2C2624] p-2.5 font-bold text-xs text-[#2C2624] focus:outline-none focus:border-[#B94D24]"
                />
              </div>
            </div>
            <p className="text-[10px] font-bold text-[#2C2624]/60 leading-relaxed">
              Used for internal identification on this requirement only. These values are saved as a snapshot for this
              requirement and do not change your account or business profile.
            </p>
          </div>
        )}

        {directVendorFlow && (
          <div className="p-3 bg-[#FFE1C3] border-2 border-[#2C2624] text-xs font-black">
            Direct supplier invitation: {selectedVendors.map(v => v.name).join(", ")}
          </div>
        )}

        {/* Delivery Details (Exact Screenshot 2 3-col layout) */}
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          <div className="md:col-span-2">
            <label className="block text-xs font-black uppercase tracking-wider mb-1 text-[#2C2624]">
              Site Delivery Address <span className="text-[#B94D24]">*</span>
            </label>
            <input
              type="text"
              readOnly={isView}
              value={reqDeliveryAddress}
              onChange={(e) => {
                if (isView) return;
                setReqDeliveryAddress(e.target.value);
                if (fieldErrors.delivery_address) setFieldErrors((prev) => ({ ...prev, delivery_address: "" }));
              }}
              placeholder="e.g. Plot 14, Main Road, Vadasery"
              required={!isView}
              className="w-full bg-white border-3 border-[#2C2624] p-2.5 font-bold text-xs text-[#2C2624] focus:outline-none focus:border-[#B94D24]"
            />
            {fieldErrors.delivery_address && <p className="mt-1 text-[11px] font-bold text-[#7D301A]">{fieldErrors.delivery_address}</p>}
          </div>

          <div>
            <label className="block text-xs font-black uppercase tracking-wider mb-1 text-[#2C2624]">
              Required Delivery Date <span className="text-[#B94D24]">*</span>
            </label>
            {isView ? (
              <div className="w-full bg-white border-3 border-[#2C2624] p-2.5 font-bold text-xs text-[#2C2624]">
                {reqDeliveryDate || "Open Schedule"}
              </div>
            ) : (
              <input
                type="date"
                min={todayInputValue()}
                required
                value={reqDeliveryDate}
                onChange={(e) => {
                  setReqDeliveryDate(e.target.value);
                  if (fieldErrors.delivery_date) setFieldErrors((prev) => ({ ...prev, delivery_date: "" }));
                }}
                className="w-full bg-white border-3 border-[#2C2624] p-2 font-bold text-xs text-[#2C2624] focus:outline-none focus:border-[#B94D24]"
              />
            )}
            {fieldErrors.delivery_date && <p className="mt-1 text-[11px] font-bold text-[#7D301A]">{fieldErrors.delivery_date}</p>}
          </div>
        </div>

        {!isView && <RfqSubmissionTimingControl id="requirement-rfq-window"
          mode={rfqSubmissionMode} onMode={setRfqSubmissionMode} customIst={rfqCustomClosing}
          onCustomIst={setRfqCustomClosing} deliveryDate={reqDeliveryDate} error={fieldErrors.submission_timing} />}

        {/* Material Line Items Container (Exact Screenshot 2 Boxed Style) */}
        <div className="border-3 border-[#2C2624] p-4 bg-white space-y-4">
          <div className="flex flex-wrap justify-between items-center gap-2 border-b-2 border-[#2C2624] pb-2">
            <span className="text-xs font-black uppercase tracking-wider text-[#2C2624]">
              Material Line Items ({reqItems.length})
            </span>
            {!isView && (
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => setShowBulkPanel(!showBulkPanel)}
                  className="px-3 py-1 bg-[#FFE1C3] text-[#2C2624] font-black uppercase text-xs border-2 border-[#2C2624] hover:bg-[#2C2624] hover:text-white transition"
                >
                  {showBulkPanel ? "Hide Bulk / CSV" : "📥 Bulk Paste / CSV"}
                </button>
                <button
                  type="button"
                  onClick={() => addRequirementRow("material")}
                  className="px-3 py-1 bg-[#B94D24] text-white font-black uppercase text-xs border-2 border-[#2C2624] hover:bg-[#2C2624] hover:text-white transition"
                >
                  + Add Material Row
                </button>
                <button
                  type="button"
                  onClick={() => addRequirementRow("service")}
                  className="px-3 py-1 bg-[#FFE1C3] text-[#2C2624] font-black uppercase text-xs border-2 border-[#2C2624] hover:bg-[#2C2624] hover:text-white transition"
                >
                  + Add Service / Equipment Row
                </button>
              </div>
            )}
          </div>

          {bulkNotice && (
            <div className="p-2.5 bg-[#FFE1C3] border-2 border-[#2C2624] text-xs font-bold text-[#2C2624]">
              ✓ {bulkNotice}
            </div>
          )}

          {!isView && showBulkPanel && (
            <div className="p-4 bg-[#FEF7EC] border-2 border-[#2C2624] space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <div className="text-xs font-black uppercase text-[#2C2624]">
                    Bulk Paste or CSV Requirement Intake
                  </div>
                  <p className="text-[11px] font-bold text-[#2C2624]">
                    Paste from Excel/WhatsApp (one item per line, e.g. <code>Cement 53 Grade - 100 Bags</code> or CSV rows) or upload a <code>.csv</code> file.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={handleDownloadSampleCsv}
                  className="px-2.5 py-1 bg-white text-[#2C2624] font-black uppercase text-[10px] border-2 border-[#2C2624] hover:bg-[#FEF7EC]"
                >
                  📄 Sample CSV
                </button>
              </div>

              <textarea
                rows={4}
                value={bulkText}
                onChange={(e) => setBulkText(e.target.value)}
                placeholder={`UltraTech Cement 53 Grade, 100, Bags, Cement & Aggregates, OPC 53\nFe550D TMT Steel 12mm - 5 Tonnes\n500 Nos Solid Concrete Block 6 inch`}
                className="w-full bg-white border-2 border-[#2C2624] p-2 font-mono text-xs text-[#2C2624]"
              />

              <div className="flex flex-wrap items-center justify-between gap-2">
                <label className="inline-flex items-center gap-2 px-3 py-1.5 bg-white text-[#2C2624] font-black uppercase text-xs border-2 border-[#2C2624] cursor-pointer hover:bg-[#FEF7EC]">
                  <span>📂 Upload CSV File</span>
                  <input
                    type="file"
                    accept=".csv,text/csv"
                    onChange={handleCsvFileUpload}
                    className="hidden"
                  />
                </label>

                <button
                  type="button"
                  disabled={isApplyingBulk || !bulkText.trim()}
                  onClick={handleBulkPasteImport}
                  className="px-4 py-1.5 bg-[#2C2624] text-white font-black uppercase text-xs border-2 border-[#2C2624] hover:bg-[#B94D24] hover:text-white disabled:opacity-50"
                >
                  {isApplyingBulk ? "Parsing & Matching..." : "Parse & Add Line Items"}
                </button>
              </div>
            </div>
          )}

          <div className="space-y-4">
            <datalist id="requirement-units">
              {["Bags","Kg","Tonnes","Nos","Sq.Ft","Cu.Ft","Cum","Meters","Litres","Hour","Day","Shift","Trip","Job","Contract","Unit"].map(u=><option key={u} value={u} />)}
            </datalist>
            {reqItems.map((item, idx) => (
              <div
                key={item.id || idx}
                className="border-2 border-[#2C2624] p-3 bg-white space-y-3 relative shadow-[2px_2px_0px_#2C2624]"
              >
                <div className="flex justify-between items-center">
                  <span className="text-[11px] font-black uppercase bg-[#2C2624] text-white px-2 py-0.5">
                    Line Item #{idx + 1}
                  </span>
                  {!isView && reqItems.length > 1 && (
                    <button
                      type="button"
                      onClick={() => removeRequirementRow(idx)}
                      className="text-[10px] font-black uppercase px-2 py-0.5 bg-white border border-[#2C2624] hover:bg-[#2C2624] hover:text-white"
                    >
                      Remove
                    </button>
                  )}
                </div>

                {isView ? <p className="font-bold">{item.material_name} &middot; {item.subcategory_name}</p> :
                  <RequirementPicker item={item} categories={categories} services={serviceCategories}
                    error={fieldErrors[`item_${idx}_name`]}
                    patch={change=>{
                      setReqItems(prev=>prev.map((line,i)=>i===idx ? {...line,...change} : line));
                      if (change.material_name) setFieldErrors(prev=>({...prev,[`item_${idx}_name`]:""}));
                    }} />}

                {/* Quantity / Unit */}
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div>
                    <label className="block text-[10px] font-black uppercase tracking-wider mb-0.5 text-[#2C2624]">
                      Quantity <span className="text-[#B94D24]">*</span>
                    </label>
                    <input
                      type="number"
                      min="1"
                      step="1"
                      readOnly={isView}
                      value={item.quantity}
                      onChange={(e) => {
                        if (isView) return;
                        const updated = [...reqItems];
                        updated[idx].quantity = Number(e.target.value);
                        setReqItems(updated);
                        if (fieldErrors[`item_${idx}_quantity`]) setFieldErrors((prev) => ({ ...prev, [`item_${idx}_quantity`]: "" }));
                      }}
                      className="w-full bg-white border-2 border-[#2C2624] p-1.5 font-bold text-xs text-[#2C2624]"
                    />
                    {fieldErrors[`item_${idx}_quantity`] && <p className="mt-1 text-[11px] font-bold text-[#7D301A]">{fieldErrors[`item_${idx}_quantity`]}</p>}
                  </div>

                  <div>
                    <label className="block text-[10px] font-black uppercase tracking-wider mb-0.5 text-[#2C2624]">
                      Unit <span className="text-[#B94D24]">*</span>
                    </label>
                    {isView ? (
                      <div className="w-full bg-white border-2 border-[#2C2624] p-1.5 font-bold text-xs text-[#2C2624]">
                        {item.unit}
                      </div>
                    ) : (
                      <input list="requirement-units" aria-label="Unit" maxLength={50} placeholder="Choose or type a unit"
                        className="w-full border-2 border-[#2C2624] p-1.5 text-xs font-bold" value={item.unit}
                        onChange={e=>setReqItems(prev=>prev.map((row,i)=>i===idx ? {...row,unit:e.target.value} : row))} />
                    )}
                    {fieldErrors[`item_${idx}_unit`] && <p role="alert">{fieldErrors[`item_${idx}_unit`]}</p>}
                  </div>
                </div>

                {/* Service / Equipment / Labour extra details */}
                {(!goods(item.requirement_kind) || item.duration_text || item.capacity_or_workers) && (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="block text-[10px] font-black uppercase tracking-wider mb-0.5 text-[#2C2624]">
                        Capacity / Equipment Model / Worker Count
                      </label>
                      <input
                        type="text"
                        readOnly={isView}
                        value={item.capacity_or_workers || ""}
                        onChange={(e) => {
                          if (isView) return;
                          const updated = [...reqItems];
                          updated[idx].capacity_or_workers = e.target.value;
                          setReqItems(updated);
                        }}
                        placeholder="e.g. 20 Ton Crane / 1.2 Cu.M / 8 Masons + 4 Helpers"
                        className="w-full bg-white border-2 border-[#2C2624] p-1.5 font-bold text-xs text-[#2C2624]"
                      />
                    </div>
                    <div>
                      <label className="block text-[10px] font-black uppercase tracking-wider mb-0.5 text-[#2C2624]">
                        Required Duration / Schedule
                      </label>
                      <input
                        type="text"
                        readOnly={isView}
                        value={item.duration_text || ""}
                        onChange={(e) => {
                          if (isView) return;
                          const updated = [...reqItems];
                          updated[idx].duration_text = e.target.value;
                          setReqItems(updated);
                        }}
                        placeholder="e.g. 5 Days / 8 Hours per shift"
                        className="w-full bg-white border-2 border-[#2C2624] p-1.5 font-bold text-xs text-[#2C2624]"
                      />
                    </div>
                  </div>
                )}

                {/* Size / Grade / Technical Specs & Notes */}
                {!isView && (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="block text-[10px] font-black uppercase tracking-wider mb-0.5 text-[#2C2624]">
                        Size / Dimensions
                      </label>
                      <input
                        type="text"
                        value={item.size_dimensions || ""}
                        onChange={(e) => {
                          const updated = [...reqItems];
                          updated[idx].size_dimensions = e.target.value;
                          setReqItems(updated);
                        }}
                        placeholder="e.g. 12mm dia x 12m length, 600x200x100mm"
                        className="w-full bg-white border-2 border-[#2C2624] p-1.5 font-bold text-xs text-[#2C2624]"
                      />
                    </div>
                    <div>
                      <label className="block text-[10px] font-black uppercase tracking-wider mb-0.5 text-[#2C2624]">
                        Grade / Type
                      </label>
                      <input
                        type="text"
                        value={item.grade_type || ""}
                        onChange={(e) => {
                          const updated = [...reqItems];
                          updated[idx].grade_type = e.target.value;
                          setReqItems(updated);
                        }}
                        placeholder="e.g. OPC 53 Grade, Fe550D, M25"
                        className="w-full bg-white border-2 border-[#2C2624] p-1.5 font-bold text-xs text-[#2C2624]"
                      />
                    </div>
                  </div>
                )}
                <div>
                  <label className="block text-[10px] font-black uppercase tracking-wider mb-0.5 text-[#2C2624]">
                    Technical Specifications & Notes (Optional)
                  </label>
                  <input
                    type="text"
                    readOnly={isView}
                    value={item.spec_notes}
                    onChange={(e) => {
                      if (isView) return;
                      const updated = [...reqItems];
                      updated[idx].spec_notes = e.target.value;
                      setReqItems(updated);
                    }}
                    placeholder={
                      isView
                        ? "No additional technical notes"
                        : "e.g. 53-grade OPC, Fe550D test-certified, 9-inch solid block"
                    }
                    className="w-full bg-white border-2 border-[#2C2624] p-1.5 font-bold text-xs text-[#2C2624]"
                  />
                </div>
              </div>
            ))}
          </div>
        </div>

        {/* Distribution Mode & Builder Instructions */}
        {!isView && (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4 p-4 bg-[#FFE1C3]/50 border-3 border-[#2C2624]">
            <div className="space-y-3">
              {!directVendorFlow && (
                <>
                  <label htmlFor="rfq-recipient-mode" className="block text-xs font-black uppercase tracking-wider text-[#2C2624]">Send RFQ To (choose one)</label>
                  <select id="rfq-recipient-mode" value={linkOnly ? "link" : recipientMode}
                    onChange={e => {
                      const value = e.target.value;
                      if (value === "link") {
                        recipientRequest.current++;
                        setLinkOnly(true);
                        setSponsoredMatches({});
                        setSelectedVendors([]);
                        setLoadedMappingKey(null);
                        setRecipientLoading(false);
                        setAllVendorsConfirmed(false);
                        setRecipientNotice(null);
                      } else changeRecipientMode(value as RecipientMode);
                    }}
                    className="w-full border-2 border-[#2C2624] bg-white p-3 text-sm font-black focus-visible:ring-2 focus-visible:ring-[#B94D24]">
                    <option value="matching">Matching Vendors</option>
                    <option value="favourites">Favourite Vendors</option>
                    <option value="all">All Vendors</option>
                    <option value="link">Copy RFQ Link Only</option>
                  </select>
                  {!linkOnly && (
                    <div className="border-2 border-[#2C2624] bg-white p-3 space-y-2">
                      <button type="button" onClick={loadRecipients} disabled={recipientLoading} className="border-2 border-[#2C2624] bg-[#FFE1C3] px-3 py-2 text-[11px] font-black uppercase disabled:opacity-50">
                        {recipientLoading ? "Loading..." : recipientMode === "matching" ? "Find Matching Vendors" : recipientMode === "favourites" ? "Load Favourite Vendors" : "Load All Vendors"}
                      </button>
                      {recipientNotice && <p role="status" className="text-[11px] font-semibold">{recipientNotice}</p>}
                      <p className="text-[11px] font-bold">Selected recipients: {selectedVendors.length}</p>
                      {recipientMode === "matching" && selectedVendors.some(v=>sponsoredMatches[v.id]) && <p className="text-[11px] font-semibold text-[#164D69]">Sponsored matches appear first (Diamond, then daily category ranks). Review or remove any supplier before submitting. No additional invitations were added.</p>}
                      {selectedVendors.length > 0 && (
                        <ul className="max-h-48 overflow-auto space-y-1 text-[11px] font-bold">
                          {selectedVendors.map(v => <li key={v.id} className="flex items-center justify-between gap-2"><span>{v.name} {recipientMode === "matching" && sponsoredMatches[v.id] && <PromotionBadge badge={sponsoredMatches[v.id].badge} rank={sponsoredMatches[v.id].rank}/>}</span>
                            {recipientMode !== "all" && <button type="button" aria-label={`Remove supplier ${v.name}`} onClick={() => setSelectedVendors(prev => prev.filter(x => x.id !== v.id))}>Remove</button>}
                          </li>)}
                        </ul>
                      )}
                      {recipientMode === "all" && (
                        <label className="flex items-start gap-2 text-[11px] font-bold">
                          <input type="checkbox" disabled={!selectedVendors.length || recipientLoading} checked={allVendorsConfirmed} onChange={e => setAllVendorsConfirmed(e.target.checked)} />
                          <span>I confirm creating RFQ invitations for all {selectedVendors.length} listed vendors. No messages are automatically sent.</span>
                        </label>
                      )}
                    </div>
                  )}
                  {linkOnly && <p className="border-2 border-[#2C2624] bg-white p-3 text-xs font-semibold">Create a shareable RFQ link only. No directory vendors will be invited now. After posting, use Copy RFQ Link to share the quotation form with any supplier.</p>}
                </>
              )}
              {directVendorFlow && <p className="text-xs font-bold">The supplier selected in the directory will receive an invitation link. No message is sent automatically.</p>}
            </div>
            <div>
              <label className="block text-xs font-black uppercase tracking-wider mb-1 text-[#2C2624]">
                General Instructions for Suppliers / Contractors
              </label>
              <textarea
                rows={4}
                value={reqInstructions}
                onChange={(e) => setReqInstructions(e.target.value)}
                placeholder="Site access hours, unloading notes, operator fuel inclusion, GST invoice terms..."
                className="w-full bg-white border-2 border-[#2C2624] p-2 font-bold text-xs text-[#2C2624]"
              />
            </div>
          </div>
        )}

        {/* Per-Vendor Signed Deep Links & Status Tracking (Mode === View) */}
        {isView && requirementData?.rfq_id && (
          isRfqSubmissionOpen({ status: requirementData.rfq_status, submission_closes_at: requirementData.submission_closes_at, submission_deadline: requirementData.submission_deadline })
          ? <VendorInviteLinksPanel
              rfqId={requirementData.rfq_id}
              rfqNumber={requirementData.rfq_number}
              title={requirementData.title}
              token={token || (typeof window !== "undefined" ? localStorage.getItem("nb_token") || "" : "")}
              initialInvitations={requirementData.invited_vendors || []}
            />
          : <Link href={`/portal/builder/rfqs/${encodeURIComponent(requirementData.rfq_id)}`}
              className="block text-sm font-black underline">View RFQ details and quotation history →</Link>
        )}

        {/* Bottom Notice */}
        <div className="p-3 bg-white border-2 border-[#2C2624] text-[11px] font-bold uppercase text-[#2C2624]/80">
          {isView ? (
            <>
              Permanent Requirement ID:{" "}
              <span className="font-mono font-black text-[#2C2624]">
                {requirementData?.requirement_code || requirementData?.id}
              </span>
              {requirementData?.rfq_number && (
                <>
                  {" "}
                  &bull; Linked RFQ:{" "}
                  <span className="font-mono font-black text-[#2C2624]">
                    {requirementData.rfq_number}
                  </span>
                </>
              )}
            </>
          ) : (
            <>
              Notice: A permanent requirement ID (e.g.{" "}
              <span className="font-mono font-black text-[#2C2624]">REQ-YYYYMMDD-XXX</span>) and an RFQ will be created on submission. You can then generate signed vendor invitation links to share with suppliers.
            </>
          )}
        </div>
        </>
        )}

        {/* Footer Buttons */}
        <div className="pt-2 flex flex-wrap justify-between items-center gap-3">
          {isView && requirementData?.rfq_id ? (
            <Link
              href={`/portal/builder/rfqs/${requirementData.rfq_id}/compare`}
              className="px-5 py-2.5 bg-[#FFE1C3] text-[#2C2624] font-black uppercase text-xs border-2 border-[#2C2624] shadow-[2px_2px_0px_#2C2624] hover:translate-x-[1px] hover:translate-y-[1px] transition"
            >
              Compare Quotations ({requirementData.quotes_count || 0}) &rarr;
            </Link>
          ) : (
            <div />
          )}

          <div className="flex justify-end gap-3">
            {onClose && (
              <button
                type="button"
                onClick={onClose}
                className="px-4 py-2.5 bg-white text-[#2C2624] font-black uppercase text-xs border-2 border-[#2C2624] hover:bg-[#2C2624] hover:text-white"
              >
                {isView ? "Close View" : "Cancel"}
              </button>
            )}
            {!isView && reviewStep && (
              <button
                type="button"
                onClick={() => setReviewStep(false)}
                disabled={isCreatingReq}
                className="px-5 py-2.5 bg-white text-[#2C2624] font-black uppercase text-xs border-2 border-[#2C2624] hover:bg-[#FEF7EC]"
              >
                Edit Requirement
              </button>
            )}
            {!isView && (
              <button
                type="submit"
                disabled={isCreatingReq || Boolean(directInviteRetry)}
                className="px-6 py-2.5 bg-[#B94D24] text-white font-black uppercase text-xs border-3 border-[#2C2624] shadow-[3px_3px_0px_#2C2624] hover:translate-x-[1px] hover:translate-y-[1px] hover:shadow-none disabled:opacity-50"
              >
                {isCreatingReq
                  ? submissionStage
                  : reviewStep
                  ? "Confirm & Submit Requirement"
                  : "Review Requirement"}
              </button>
            )}
          </div>
        </div>
      </form>
    </div>
  );
}
