# Connect and Builds

> B2B Construction Materials Directory & Procurement SaaS Platform for Kanyakumari District & Nagercoil.

---

## 🏗️ Overview

Connect and Builds transforms the regional construction material supply chain across Kanyakumari District by bridging builders, contractors, quarry operators, ready-mix yards, and material vendors into a single deterministic procurement platform.

- **Verified Regional Catalogue:** 6,319 construction materials across 10 canonical categories and 184 subcategories.
- **Local Vendor Directory:** 272 building material suppliers across Nagercoil, Thuckalay, Marthandam, Colachel, and neighboring taluks, preserving all 70 original vendor cross-reference aliases (180 mapping entries).
- **Locality Preservation:** 129 original locality strings preserved (42 verified postal mappings, 87 flagged for human review).
- **Separate Vendor Category Mapping:** The additional "Security & Surveillance" / Unmapped category from source vendor listings is documented separately in `OPEN_DECISIONS.md` (DEC-06) without altering the canonical material taxonomy.
- **Deterministic Procurement Engine:** Builder indents → supplier matching → automated RFQs → side-by-side quote comparison in signed integer paise (`_paise`) with configurable GST rates (0%, 5%, 12%, 18%, 28%) → binding digital Purchase Orders (`PO-NGL-YYYY-XXXX`).
- **DEC-04 Commercial Model Status:** Purchase Order legal ownership and contractual model remain strictly **OPEN** pending legal counsel review and user approval.
- **DPDP Act 2023 Compliance:** Legacy phone numbers are privacy-gated and unverified until claimed with explicit opt-in.
- **Enterprise ERP Intake:** Clean integration boundary for Amal ERP webhook indents with idempotent deduplication.

---

## 🚀 Quick Start

### 1. Backend Service (FastAPI + Python 3.12+)

```bash
cd apps/api
python -m pip install -r requirements.txt
python ../../packages/seed/seed_db.py  # Ingests 6,319 materials and 272 vendors
python src/main.py
```
- Interactive API Docs (Swagger): `http://localhost:8000/docs`
- Health Endpoint: `http://localhost:8000/api/v1/health`

### 2. Frontend Application (Next.js 15 + TypeScript)

```bash
cd apps/web
npm install
npm run dev
```
- Web Application: `http://localhost:3000`
- Materials Catalogue: `http://localhost:3000/catalogue`
- Vendor Directory: `http://localhost:3000/vendors`
- Builder Procurement Portal: `http://localhost:3000/portal/builder`
- Supplier Portal: `http://localhost:3000/portal/vendor`
- Admin Sign In: `http://localhost:3000/login/admin`

### 3. Automated Test Suite

```bash
pytest apps/api/tests -v
```

---

## 🏛️ Monorepo Architecture

```
connect_and_builds/
├── apps/
│   ├── api/                     # FastAPI Modular Monolith Backend
│   │   ├── src/
│   │   │   ├── core/            # Config, JWT Security, RBAC & Audit Logger
│   │   │   ├── modules/         # Domain Routers (Catalogue, Vendors, Procurement, Amal, Admin)
│   │   │   └── main.py          # FastAPI application entrypoint
│   │   └── tests/               # Pytest integration test suite
│   └── web/                     # Next.js 15 App Router Frontend
│       ├── src/
│       │   ├── app/             # Public catalogue, vendor directory, portals
│       │   └── lib/             # API client & helpers
├── packages/
│   ├── db/                      # SQLAlchemy 2.0 ORM models & Alembic migrations
│   │   ├── alembic/             # Versioned schema migrations
│   │   ├── models/              # Canonical schemas (ULID keys, integer paise)
│   │   └── session.py           # DB session factory & connection pool
│   └── seed/                    # Catalogue & vendor data ingestion
│       ├── data/                # Canonical JSON fixtures (6,319 materials, 272 vendors)
│       ├── extract_data.py      # HTML extraction pipeline
│       └── seed_db.py           # Idempotent database seeder
├── docs/                        # Architecture & decision logs
├── docker-compose.yml           # PostgreSQL 16 & Redis 7
└── README.md
```

---

## 🛡️ Non-Negotiable Core Rules

1. **Integer Paise Financial Calculations:** All financial fields use signed 64-bit integers with `_paise` suffix. Floating-point currency arithmetic is strictly prohibited.
2. **AI Boundary:** AI models may extract, summarize, or classify text, but never approve prices, select commercial winners, or issue purchase orders.
3. **Multi-Tenant Data Isolation:** Multi-tenant access controls enforce strict `org_id` boundaries on every tenant-scoped query.
4. **Zero MATERIQ Interaction:** Complete project isolation maintained.
