# Fleet Orbit — API Server

*Every load, in its right orbit.*

Production-grade REST & Socket.IO backend for **Fleet Orbit**, a single-company vehicle and delivery management system.

## Tech Stack

- **Runtime:** Node.js + Express + TypeScript (strict, zero `any`)
- **Database:** PostgreSQL (Neon) + Prisma ORM v6 (integer grams, millilitres, and `BigInt` BDT paisa)
- **Validation:** Zod
- **Real-time:** Socket.IO (authenticated via single-use tickets, server-assigned rooms)
- **Payments:** SSLCommerz sandbox adapter + idempotent cookie-less IPN + COD state machine
- **AI Assistant:** `@google/genai` (OrbitAI) with deterministic TypeScript tool fallback & human confirmation proposals
- **Testing:** Vitest + Supertest

## API Modules (`/api/v1`)

| Prefix | Purpose |
|---|---|
| `/health`, `/ready` | Process liveness & PostgreSQL readiness |
| `/auth` | Customer register, login, rotating refresh tokens, logout, password reset, staff invites, socket tickets |
| `/users`, `/audit-logs`, `/notifications` | Admin user directory, status suspension, audit trail, in-app notifications |
| `/vehicles` | Vehicle registry, document expiries, durable state lock, capacity conflict guard (`BR-22`), `/eligible` |
| `/drivers` | Driver profiles, licence expiry/class compatibility (`BR-08`), `/eligible` |
| `/maintenance` | Maintenance lifecycle (`start`, `complete`, explicit inspection `release-vehicle`) |
| `/pricing`, `/shipments`, `/track/:code` | Effective-dated BDT rates, authoritative server quote, booking snapshots, ownership isolation, public privacy-safe tracking |
| `/trips`, `/exceptions` | Draft trips, `FOR UPDATE` transactional locking, stop order check, atomic assign, driver accept/decline/start/pause/resume/complete, issue reporting |
| `/trips/:id/location`, `/tracking/*` | Live GPS vs labelled `SIMULATED` events, stale threshold, customer last-mile privacy gate |
| `/shipments/:id/pod/*`, `/invoices/:id` | 6-digit hashed OTP, 5-attempt lock, private evidence keys, Admin audited override, e-POD/invoice DTO |
| `/payments` | SSLCommerz init, non-authoritative browser returns, idempotent IPN, COD collect/settle, immutable refunds |
| `/reports` | PostgreSQL aggregation reports (`overview`, `operations`, `fleet`, `revenue`, `drivers`) |
| `/ai`, `/ai/agents` | Role-scoped OrbitAI chat plus bounded EJP-14 agents (`dispatch-fit`, `maintenance-brief`, `delivery-status`) |
| `/support` | Customer support tickets |

## Bounded AI Agents (EJP-14)

Fleet Orbit includes three bounded, read-only, evidence-grounded AI agents under `/api/v1/ai/agents`. Hard business rules (payload capacity, maintenance locks, licence validity, `FOR UPDATE` transactional assignment, and ownership checks) remain strictly enforced in backend TypeScript/PostgreSQL — never by the LLM.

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

| Endpoint | Roles | Purpose |
|---|---|---|
| `POST /api/v1/ai/agents/dispatch-fit` | `ADMIN`, `DISPATCHER` | Calculates remaining integer kg/L capacity, excludes overloaded/busy/maintenance vehicles, matches free compatible drivers, and returns ranked evidence (`E1..En`). UI can apply the top match before using the existing `Assign Trip` transaction. |
| `POST /api/v1/ai/agents/maintenance-brief` | `ADMIN`, `FLEET_MANAGER` | Scans overdue services, missing vehicle fields, open maintenance, expired/expiring driver licences, open exceptions, and delayed shipments (>24h stale). Never certifies roadworthiness or mutates records. |
| `POST /api/v1/ai/agents/delivery-status` | `CUSTOMER` (owner only) | Summarizes the customer's own shipment timeline and POD presence. Sends zero street addresses, phones, emails, or GPS coordinates to external models. |

### Limitations & Prototype Notes
- Uses synthetic demo data in public testing; do not send real PII, addresses, phone numbers, or live driver GPS to free external AI tiers.
- Modes are labeled honestly as `live` (with `provider` and `model`) or `fallback` (verified deterministic records when disabled, unconfigured, rate-limited, or invalid output occurs).
- Persistent daily quotas use the existing `AuditLog` table (`action = 'AI_AGENT_RUN'`) storing only non-PII metadata (no raw prompts or API keys).
- Env flags: `AI_AGENTS_ENABLED=true|false`, `AI_PROVIDER=gemini|openrouter|groq|nvidia|ollama`, optional `AI_FALLBACK_PROVIDER`, `AI_PER_USER_DAILY_LIMIT=8`, `AI_GLOBAL_DAILY_LIMIT=40`.

## Local Setup

```bash
npm install
# Create .env with DATABASE_URL, DIRECT_URL, JWT secrets, and optional AI provider key
npx prisma generate
npx prisma db push
# Apply partial unique indexes from prisma/sql/partial_unique_indexes.sql
npm run prisma:seed
npm run dev
```

## Verification Scripts

- `npm run typecheck`
- `npm run lint`
- `npm run format:check`
- `npm test`
- `npm run build`
