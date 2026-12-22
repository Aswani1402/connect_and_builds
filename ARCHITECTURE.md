# ARCHITECTURE.md — System Architecture & Workflow Specifications

## 1. High-Level Architecture

Connect and Builds is designed as a **Modular Monolith** with clear bounded contexts, supported by an asynchronous worker queue and relational PostgreSQL database.

```
┌────────────────────────────────────────────────────────────────────────┐
│                        Next.js 15 Web Application                      │
│     (Public Catalogue / Vendor Directory / Builder & Supplier Portals)  │
└───────────────────────────────────┬────────────────────────────────────┘
                                    │ HTTPS / REST (JSON)
                                    ▼
┌────────────────────────────────────────────────────────────────────────┐
│                        FastAPI 0.115+ Backend                          │
├────────────────┬─────────────────┬───────────────────┬────────────────┤
│ Auth & RBAC    │ Materials Engine│ Supplier Matching │ RFQ & Quotes   │
│ (JWT & Tenant) │ (6,319 items)   │ & Vendor Claims   │ (Integer Paise)│
├────────────────┴─────────────────┴───────────────────┴────────────────┤
│ Amal ERP Intake Boundary (Idempotent Webhook & Canonical Mapping)      │
├────────────────────────────────────────────────────────────────────────┤
│ Binding Purchase Order Generator (PO-NGL-YYYY-XXXX Sequential Engine)  │
└───────────────────────────────────┬────────────────────────────────────┘
                                    │ SQLAlchemy 2.0 ORM
                                    ▼
┌────────────────────────────────────────────────────────────────────────┐
│                        PostgreSQL 16 Database                          │
│     (46 Canonical Tables, ULID Keys, Tenant Isolation by org_id)       │
└────────────────────────────────────────────────────────────────────────┘
```

---

## 2. Domain Modules

### Module 1: Auth & Multi-Tenancy (`apps/api/src/modules/auth.py`)
- Organizations partition data: `builder`, `vendor`, `admin`.
- Role-based permissions: `admin`, `buyer`, `approver`, `vendor_admin`, `viewer`.
- Every tenant entity carries `org_id` and is strictly filtered in repository queries.

### Module 2: Canonical Catalogue & Vendor Directory (`packages/db/models/catalogue.py`, `packages/db/models/vendor.py`)
- Hierarchical structure: Categories (10) → Subcategories (184) → Materials (6,319).
- Vendor directory: 272 vendors with 70 cross-category alias relationships (180 `vendor_aliases` entries).
- Locality mappings: 129 free-form town strings preserved (42 verified postal mappings, 87 flagged for human review).
- Separate Vendor Taxonomy: The source vendor category "Security & Surveillance" / Unmapped is documented separately in `OPEN_DECISIONS.md` (DEC-06) and isolated from the canonical material taxonomy.

### Module 3: Vendor Directory & Trust (`apps/api/src/modules/vendors.py`)
- Directory of 272 vendors across 129 localized town strings.
- Town normalizer maps variations to 4 administrative taluks: Agastheeswaram (Nagercoil), Kalkulam (Thuckalay), Vilavancode (Marthandam), Thovalai.
- Profile claim and verification workflow with document upload.

### Module 4: Procurement & Commercial Engine (`apps/api/src/modules/procurement.py`)
- Multi-line requirements linked to project budgets.
- Automated supplier matching matching line item subcategories to vendor category mappings.
- Deterministic side-by-side comparison matrix with configurable GST (0%, 5%, 12%, 18%, 28%):
  $$\text{Landed Cost} = \sum (\text{Qty} \times \text{Unit Price}) + \text{Taxes (Paise)} + \text{Delivery Charges}$$
- Binding sequential Purchase Order issuance (`PO-NGL-YYYY-XXXX`).
- **DEC-04 Commercial Governance:** PO legal ownership and contractual model remain OPEN pending legal counsel review and user approval.

### Module 5: Amal ERP Adapter (`apps/api/src/modules/amal.py`)
- External indent intake boundary with HMAC header verification.
- Idempotent deduplication against `external_indent_id`.
- Decouples external ERP data models from internal canonical entities.
