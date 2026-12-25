# Fleet Orbit — API Server

*Every load, in its right orbit.*

Backend API and real-time operations server for **Fleet Orbit**, a full-stack single-company vehicle and delivery management system.

## Tech Stack

- **Runtime:** Node.js + Express + TypeScript
- **Database:** PostgreSQL (Neon) + Prisma ORM
- **Validation:** Zod
- **Real-time:** Socket.IO (planned in Gate B)
- **Payments:** SSLCommerz sandbox behind a provider adapter (planned in Gate B)
- **AI Assistant:** `@google/genai` with deterministic read/proposal tools (planned in Gate B)
- **Testing:** Vitest + Supertest

## Documentation

- [FleetOrbit-Documentation.md](./docs/FleetOrbit-Documentation.md) — product and technical source of truth
- [Comparison-and-Decision-Log.md](./docs/Comparison-and-Decision-Log.md) — adopted decisions and open mentor questions
- [FleetOrbit-Agent-Rules.md](./docs/FleetOrbit-Agent-Rules.md) — engineering and agent rules

## Companion Repository

- Frontend Web App: `https://github.com/Saidulhimu/FleetOrbit-client`

## Local Setup

```bash
npm install
cp .env.example .env
# Fill in DATABASE_URL, DIRECT_URL, and secrets in .env
npm run dev
```

## Health Endpoints

- `GET /api/v1/health` — process liveness check
- `GET /api/v1/ready` — dependency readiness check (PostgreSQL)

## Deployment Note

Deploy this API on a persistent Node.js host supporting WebSockets (e.g., Render, Railway, or Fly.io) so Socket.IO runs reliably.
