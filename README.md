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
| `/ai` | Role-scoped OrbitAI chat & human-confirmed proposal workflow |
| `/support` | Customer support tickets |

## Local Setup

```bash
npm install
cp .env.example .env
# Fill in DATABASE_URL, DIRECT_URL, and strong random JWT secrets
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
