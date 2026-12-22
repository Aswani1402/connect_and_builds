# DEPLOYMENT.md — Production & Staging Deployment Guide

## 1. Architecture

The **canonical production deployment is Vercel-hosted Next.js** with a Neon PostgreSQL database.

Browser → Vercel (Next.js frontend + serverless API routes) → Neon PostgreSQL

All API routes are serverless functions deployed on Vercel. There is **no separate FastAPI server in production**.

FastAPI (`apps/api/`) remains available for local development, testing, and future standalone hosting, but it is not a production dependency.

### Frontend API client

The frontend `src/lib/api.ts` `getApiBaseUrl()` function returns `/api/v1` by default. This causes all browser requests to go to the same Vercel deployment (same-origin). **Do not set `NEXT_PUBLIC_API_URL` to an external FastAPI server in production.**

```
Browser → https://connectandbuilds.vercel.app/api/v1/...  (Vercel Next.js serverless)
               ↓
         Next.js API routes (catch-all + individual)
               ↓
         Neon PostgreSQL (DATABASE_URL in Vercel env vars)
```

## 2. Prerequisites

- Vercel account with the Next.js application linked
- Neon PostgreSQL project (serverless compute enabled)
- Node.js 20+ (for local development)
- Python 3.12+ (for FastAPI local development and Alembic migrations)

---

## 3. Vercel Environment Variables

Set these in the Vercel project dashboard → Settings → Environment Variables for all environments (Production, Preview, Development):

| Variable | Scope | Notes |
|---|---|---|
| `JWT_SECRET_KEY` | Server | **Required.** Generate a random 32+ byte secret. Never `NEXT_PUBLIC_`. |
| `DATABASE_URL` | Server | **Required.** Neon connection string (pooled). Not exposed to browser. |
| `DATABASE_URL_UNPOOLED` | Server | Neon unpooled connection string for Alembic operations. |
| `NEXT_PUBLIC_API_URL` | Both | **Leave unset.** Defaults to `/api/v1` (same-origin Vercel). |
| `NEXT_PUBLIC_APP_URL` | Both | Your Vercel deployment domain, e.g. `https://connectandbuilds.vercel.app` |
| `RFQ_INVITE_SECRET` | Server | Optional. Falls back to a derived key from `JWT_SECRET_KEY`. |

**Critical: Never set `JWT_SECRET_KEY` or `DATABASE_URL` as `NEXT_PUBLIC_*`.** Those prefixes are bundled into browser JavaScript. Only server-side environment variables keep secrets server-side.

### Deploy via Vercel CLI

```bash
cd apps/web
vercel --prod
```

Or connect the GitHub repository to Vercel for automatic deploys on push.

### Local development

```bash
cd apps/web
# Create .env.local with your Neon connection string and JWT secret
npm run dev
```

---

## 4. Database Deployment & Migrations (Neon)

Alembic migrations live in `packages/db/alembic/`. Run them against Neon before the first deploy:

```bash
# From project root (uses packages/db/alembic.ini)
alembic -c packages/db/alembic.ini upgrade head
```

Migrations 0001–0021 must all be applied. Do not use `Base.metadata.create_all()` as a substitute.

Seed data (6,319 materials, 272 vendors) can be loaded with:

```bash
python packages/seed/seed_db.py
```

---

## 5. FastAPI Backend (Local Development Only)

FastAPI is **not required for production**. Use it for local development and the Python test suite:

```bash
cd apps/api
# Use the same DATABASE_URL and JWT_SECRET_KEY as Next.js
cp ../.env.local .env
alembic -c ../packages/db/alembic.ini upgrade head
uvicorn src.main:app --reload --port 8000
```

FastAPI and Next.js API routes share the same Neon database and `JWT_SECRET_KEY`, so JWTs issued by one are valid for the other. This is useful for debugging API logic directly.

---

## 6. Safety and Operational Checks

- The Next.js API returns HTTP 500 when `JWT_SECRET_KEY` is missing, too short (<16 chars), or is a known placeholder. Set a strong secret in Vercel before deploying.
- `DATABASE_URL` must be set in Vercel environment variables. If missing, all `/api/v1/*` routes return HTTP 503.
- Run Alembic migrations only against a verified Neon database. The chain is `0001` through `0021`. Do not stamp an unknown legacy schema.
- `0001_initial_schema` is an immutable historical bootstrap with no downgrade. New empty databases run `alembic upgrade head`.
- The application does not send WhatsApp/SMS or external RFQ notifications unless those integrations are separately configured and approved.
- Upload parsers enforce allow-list and size/type validation. Hosted uploads are private and tenant-scoped; exposed only through short-lived signed GET URLs after ownership checks.
- Expose `/api/v1/health` through platform health checks. Do not log credentials, tokens, full phone numbers, or uploaded document contents.
- Do not set `NEXT_PUBLIC_API_URL` to a FastAPI server in production. All production traffic goes to the Vercel Next.js API routes.
