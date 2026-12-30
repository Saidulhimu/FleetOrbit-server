# Fleet Orbit — API Server

*Every load, in its right orbit.*

REST & Socket.IO backend for **Fleet Orbit**, a single-company vehicle and delivery management system for commercial logistics in Bangladesh. Enforces strict server-side invariants for payload capacity, maintenance locks, driver licence compatibility, BDT pricing, payments, and bounded EJP-14 AI agents.

## Live & Companion Repositories

- **Live Web Client (Vercel):** https://fleet-orbit-client.vercel.app
- **Client Repository:** https://github.com/Saidulhimu/FleetOrbit-client
- **Server Repository:** https://github.com/Saidulhimu/FleetOrbit-server

## Tech Stack

- **Runtime:** Node.js + Express + TypeScript (strict, zero `any`)
- **Database:** PostgreSQL (Neon) + Prisma ORM v6 (integer grams, millilitres, metres, and `BigInt` BDT paisa)
- **Validation:** Zod
- **Auth:** JWT access/refresh rotation (HttpOnly cookies + refresh family revocation) + optional Google ID token verification
- **Real-time:** Socket.IO (authenticated via single-use tickets, server-assigned rooms)
- **Payments:** SSLCommerz sandbox adapter + idempotent cookie-less IPN + COD state machine
- **Email:** Resend API adapter (for staff invitations and password resets)
- **AI:** `@google/genai` (OrbitAI role-scoped chat) + allowlisted OpenAI-compatible multi-provider gateway for bounded EJP-14 agents
- **Testing:** Vitest + Supertest

## API Modules (`/api/v1`)

| Prefix | Purpose |
|---|---|
| `/health`, `/ready` | Process liveness & PostgreSQL readiness |
| `/auth` | Customer register, Google sign-in, login, rotating refresh tokens, logout, password reset, staff invites (blocks extra `ADMIN` invites), socket tickets |
| `/users`, `/audit-logs`, `/notifications` | Admin user directory, status suspension, audit trail, in-app notifications |
| `/vehicles` | Vehicle registry, document expiries, durable state lock, capacity conflict guard (`BR-22`), `/eligible` |
| `/drivers` | Driver profiles, `/unlinked-users` (collision-free `BD-DL-YYYY-NNNN` suggestion), licence expiry/class compatibility (`BR-08`), `/eligible` |
| `/maintenance` | Maintenance lifecycle (`start`, `complete`, explicit inspection `release-vehicle`) |
| `/pricing`, `/shipments`, `/track/:code` | Effective-dated BDT rates, authoritative server quote, booking snapshots, ownership isolation, public privacy-safe tracking |
| `/trips`, `/exceptions` | Draft trips, `FOR UPDATE` transactional locking, stop order check, atomic assign, driver accept/decline/start/pause/resume/complete, issue reporting |
| `/trips/:id/location`, `/tracking/*` | Live GPS vs labelled `SIMULATED` events, stale threshold, customer last-mile privacy gate |
| `/shipments/:id/pod/*`, `/invoices/:id` | 6-digit hashed OTP, 5-attempt lock, optional photo/signature keys, Admin audited override, e-POD/invoice DTO |
| `/payments` | SSLCommerz init, non-authoritative browser returns, idempotent IPN, COD collect/settle, immutable refunds |
| `/reports` | PostgreSQL aggregation reports (`overview`, `operations`, `fleet`, `revenue`, `drivers`) |
| `/ai`, `/ai/agents` | Role-scoped OrbitAI chat plus bounded EJP-14 agents (`dispatch-fit`, `maintenance-brief`, `delivery-status`) |
| `/support` | Customer support tickets |

## Database Design (PostgreSQL + Prisma)

The schema (`prisma/schema.prisma`) contains **27 relational models**:
- **Identity & Access:** `User`, `RefreshToken`, `StaffInvitation`, `PasswordResetToken`
- **Fleet & Compliance:** `DriverProfile`, `Vehicle`, `Maintenance`
- **Shipments & Dispatch:** `PricingRate`, `Shipment`, `Trip`, `TripShipment`, `TripStop`, `TripAssignment`, `ShipmentStatusEvent`, `TripStatusEvent`, `TrackingEvent`, `ProofOfDelivery`
- **Operations & Support:** `OperationalException`, `SupportTicket`, `AuditLog`, `Notification`
- **Payments & Billing:** `Payment`, `PaymentEvent`, `Refund`
- **AI Operations:** `AiConversation`, `AiMessage`, `AiProposal`

```mermaid
erDiagram
  User ||--o| DriverProfile : has
  User ||--o{ Shipment : books
  User ||--o{ Trip : dispatches
  User ||--o{ AuditLog : generates
  Vehicle ||--o{ Maintenance : undergoes
  Vehicle ||--o{ Trip : assigned_to
  DriverProfile ||--o{ Trip : drives
  Trip ||--o{ TripShipment : links
  Shipment ||--o{ TripShipment : included_in
  Trip ||--o{ TripStop : follows
  Trip ||--o{ TrackingEvent : emits
  Shipment ||--o{ ShipmentStatusEvent : logs
  Shipment ||--o| ProofOfDelivery : verified_by
  Shipment ||--o{ Payment : paid_via
  Payment ||--o{ PaymentEvent : records
  Payment ||--o{ Refund : refunded_by
```

### Precision & Concurrency Invariants
- **Exact integer math:** `weightG` / `maxWeightG` (grams), `volumeMl` / `maxVolumeMl` (millilitres), `estimatedDistM` (metres), and `pricePaisa` / `costPaisa` (`BigInt` BDT paisa serialized as strings in JSON).
- **Partial unique indexes (`prisma/sql/partial_unique_indexes.sql`):**
  - `one_active_trip_per_vehicle` (`ASSIGNED`, `ACCEPTED`, `IN_PROGRESS`, `PAUSED`)
  - `one_active_trip_per_driver` (`ASSIGNED`, `ACCEPTED`, `IN_PROGRESS`, `PAUSED`)
  - `one_open_trip_per_shipment` (`releasedAt IS NULL`)
- **Transactional locking:** Trip assignment runs inside PostgreSQL transactions with row locking (`FOR UPDATE`) to guard capacity and exclusivity under concurrent dispatch requests.

## Bounded AI Agents (EJP-14)

Fleet Orbit implements three bounded, read-only, evidence-grounded AI agents under `/api/v1/ai/agents`. Hard business rules (payload capacity, maintenance locks, licence validity, `FOR UPDATE` transactional assignment, and ownership checks) remain strictly enforced in TypeScript/PostgreSQL — never by the LLM.

```mermaid
flowchart LR
  UI["Role Dashboard Button"] --> Auth["JWT Auth + Role/Ownership"]
  Auth --> Cache["User-Scoped Cache (5 min)"]
  Cache --> Quota["AuditLog Daily Quota (8/user · 40/global)"]
  Quota --> Tool["Deterministic Read Tool (E1..En)"]
  Tool --> GW["Allowlisted AI Gateway (8s timeout)"]
  GW --> Val["Zod + Evidence Allowlist Validator"]
  Val -->|Valid| Live["Live JSON Result"]
  Val -->|Invalid / Error / Off| FB["Labeled Deterministic Fallback"]
```

### Agent Goals, Tools & Data Scope

| Endpoint | Roles | Tool & Privacy Scope (`modelText` sent to LLM vs UI `text`) |
|---|---|---|
| `POST /api/v1/ai/agents/dispatch-fit` | `ADMIN`, `DISPATCHER` | `gatherDispatchFitFacts`: Computes remaining integer kg/L capacity, rejects overloaded/busy/maintenance vehicles, matches free compatible drivers. Sends **pseudonymized aliases** (`Vehicle-1`, `Driver-1`, numeric kg/L/%, licence class) to LLM; strips names, registration plates, route cities, trip codes, and DB IDs. |
| `POST /api/v1/ai/agents/maintenance-brief` | `ADMIN`, `FLEET_MANAGER` | `gatherMaintenanceBriefFacts`: Detects overdue service dates/odometers, missing fields, open maintenance, expired/expiring licences, open exceptions, and stale shipments (>24h). Sends **pseudonymized aliases** (`Vehicle-1`, `Driver-1`, `Active shipment #1`) and flags; strips names, plates, tracking codes, and free-text exception descriptions. Never certifies roadworthiness or safety. |
| `POST /api/v1/ai/agents/delivery-status` | `CUSTOMER` (owner only) | `gatherCustomerStatusFacts`: Ownership-scoped lookup of the customer's own shipment timeline and POD presence flags. Sends city-level route, status, payment method/status, UTC milestone timestamps, and yes/no POD flags; sends **zero street addresses, tracking codes, names, phones, emails, or GPS coordinates**. |

### Model Provider, Gateway & Fallback Policy
- **Primary provider:** Configured via `AI_PROVIDER` (`gemini` default using `gemini-3.5-flash-lite`; also supports `openrouter` (`openrouter/free`), `groq`, `nvidia`, and local `ollama`).
- **Gateway guards (`src/modules/ai/gateway.ts`):**
  - Fixed allowlisted HTTPS endpoints only (client cannot supply URL, model, or key).
  - `MAX_OUTPUT_TOKENS = 450`, `temperature = 0.1`, `8s` timeout, `redirect: 'error'`, max `12,000` input chars.
  - `429` / `402` / `401` errors **never retry** across providers (respects quota/billing limits).
  - Transient `5xx` or network errors retry **at most once** only if an explicit `AI_FALLBACK_PROVIDER` is configured.
- **Deterministic fallback:** When `AI_AGENTS_ENABLED=false`, provider keys are missing, quota is exceeded, timeout hits, or output fails Zod / evidence-ID allowlist validation, the route returns deterministic verified evidence labeled `"AI unavailable — verified data"`.
- **Caching & persistent quota (`src/modules/ai/quota.ts`):**
  - 5-minute in-memory user-scoped cache keyed by `userId + agent + inputHash + dataVersion`.
  - Persistent daily quota (`AI_PER_USER_DAILY_LIMIT=8`, `AI_GLOBAL_DAILY_LIMIT=40`) tracked via the existing `AuditLog` table (`action = 'AI_AGENT_RUN'`) storing metadata only (no raw prompts, PII, or keys).

## Synthetic Demo Login Credentials

Seeded via `prisma/seed.ts` for local/demo evaluation. **All accounts are synthetic; never use demo passwords in real production.** Production seeding requires explicitly setting `SEED_DEMO_PASSWORD`.

| Role | Email | Dev Seed Password | Profile Notes |
|---|---|---|---|
| `ADMIN` | `admin@fleetorbit.local` | `FleetOrbit#2026` | System Admin |
| `DISPATCHER` | `dispatcher@fleetorbit.local` | `FleetOrbit#2026` | Tariq Mahmud |
| `FLEET_MANAGER` | `fleet@fleetorbit.local` | `FleetOrbit#2026` | Nadia Rahman |
| `DRIVER` | `driver1@fleetorbit.local` | `FleetOrbit#2026` | Kamrul Hasan (`HEAVY`, valid licence) |
| `DRIVER` | `driver2@fleetorbit.local` | `FleetOrbit#2026` | Rafiq Islam (`LIGHT`, expired licence demo) |
| `CUSTOMER` | `customer@fleetorbit.local` | `FleetOrbit#2026` | Ayesha Siddika (owns seeded demo shipments) |

## Environment Variables Reference

Create `.env` locally or configure on **Render -> Environment**. *(No `.env.example` file is committed in this repo by project preference; use the placeholder table below and never commit real secrets.)*

| Variable | Required | Example / Placeholder | Purpose |
|---|---|---|---|
| `NODE_ENV` | Optional | `development` / `production` | Runtime environment (`production` enforces strong secrets & `DATABASE_URL`) |
| `PORT` | Optional | `5000` | HTTP server port |
| `WEB_ORIGIN` | Yes | `http://localhost:3000` | Allowed CORS & cookie origin (set to Vercel URL in prod) |
| `API_PUBLIC_URL` | Yes | `http://localhost:5000` | Public API base URL for callbacks |
| `DATABASE_URL` | Yes (prod) | `postgresql://user:pass@host/db?sslmode=require` | Neon/PostgreSQL pooled connection URL |
| `DIRECT_URL` | Optional | `postgresql://user:pass@host/db?sslmode=require` | Direct PostgreSQL URL for Prisma schema push |
| `ACCESS_TOKEN_SECRET` | Yes (prod) | `replace-with-32+-char-random-secret` | JWT access signing secret |
| `REFRESH_TOKEN_SECRET` | Yes (prod) | `replace-with-32+-char-random-secret` | JWT refresh signing secret |
| `COOKIE_SAME_SITE` | Optional | `lax` (`none` for cross-site prod) | Cookie SameSite attribute |
| `GOOGLE_CLIENT_ID` | Optional | `your-google-client-id.apps.googleusercontent.com` | Verifies Google Sign-In ID tokens |
| `RESEND_API_KEY` | Optional | `re_xxxxxxxxx` | Sends staff invite & password reset emails |
| `EMAIL_FROM` | Optional | `Fleet Orbit <onboarding@resend.dev>` | Sender address for transactional emails |
| `PAYMENT_PROVIDER` | Optional | `sslcommerz` \| `sandbox_mock` | Payment gateway mode |
| `SSL_STORE_ID` / `SSL_STORE_PASSWORD` | Optional | `your-sandbox-store-id` / `your-password` | SSLCommerz sandbox credentials (`SSL_IS_LIVE=false`) |
| `AI_AGENTS_ENABLED` | Optional | `true` \| `false` | Global kill-switch for bounded AI agents |
| `AI_PROVIDER` | Optional | `gemini` \| `openrouter` \| `groq` \| `nvidia` \| `ollama` | Primary AI gateway provider |
| `AI_FALLBACK_PROVIDER` | Optional | `openrouter` (optional backup) | Used once on transient `5xx`/network errors only |
| `GEMINI_API_KEY` / `GEMINI_MODEL` | Optional | `your-gemini-key` / `gemini-3.5-flash-lite` | Gemini provider config |
| `OPENROUTER_API_KEY` | Optional | `sk-or-v1-...` | OpenRouter free router (`openrouter/free`) |
| `GROQ_API_KEY` / `GROQ_MODEL` | Optional | `gsk_...` / `openai/gpt-oss-20b` | Groq OpenAI-compatible config |
| `NVIDIA_API_KEY` / `NVIDIA_MODEL` | Optional | `nvapi-...` / `model-id` | NVIDIA NIM prototype config |
| `OLLAMA_MODEL` | Optional | `llama3.2:3b` | Local-only Ollama model (`127.0.0.1:11434`) |
| `AI_PER_USER_DAILY_LIMIT` | Optional | `8` | Persistent daily agent limit per user (max `200`) |
| `AI_GLOBAL_DAILY_LIMIT` | Optional | `40` | Persistent global daily agent limit (max `1000`) |
| `SEED_DEMO_PASSWORD` | Prod seed | `strong-demo-password` | Required when running `prisma:seed` with `NODE_ENV=production` |

## How to Run Locally

```bash
npm install
# Create .env using the Environment Variables Reference above
npx prisma generate
npx prisma db push
# Apply partial unique indexes from prisma/sql/partial_unique_indexes.sql
npm run prisma:seed
npm run dev
```

## Verification & Actual Test Results

Latest local verification on `main`:
- `npm run format:check` — **PASS** (Prettier clean across `src/**/*.ts`)
- `npm run typecheck` — **PASS** (exit `0`, strict TypeScript)
- `npm run lint` — **PASS** (exit `0`, ESLint clean)
- `npm test` — **PASS** (`5` test files, `29/29` Vitest tests passed — unit + integration including RBAC, capacity, pricing, auth, and bounded AI agents/fallback/gateway)
- `npm run build` — **PASS** (compiled cleanly to `dist/`)

## Limitations & Prototype Notes

- **Synthetic data recommended for free AI tiers:** Free external LLM tiers may retain prompts for service improvement; use synthetic demo records only and avoid real PII, phone numbers, street addresses, or live GPS.
- **Evidence ID validation reduces but does not eliminate all LLM phrasing errors:** Allowlisting `[E1..En]` ensures cited evidence IDs exist, while deterministic backend code remains authoritative for all numbers, capacities, eligibility, and permissions.
- **In-memory cache is single-instance:** The 5-minute agent cache resets on server restart; daily quotas are persistent in PostgreSQL (`AuditLog`).
- **Payments & email:** Defaults to SSLCommerz sandbox and Resend dev sender for demo evaluation.
- **No `.env.example` committed:** Per repository preference, environment variable names and placeholders are documented directly in this README instead of a `.env.example` file.
