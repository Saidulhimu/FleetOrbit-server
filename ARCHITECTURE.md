# FleetOrbit Server — Architecture Guide

This document describes the folder structure, API architecture, security layers, and precision conventions for `FleetOrbit-server` (Node.js + Express + TypeScript + Prisma + PostgreSQL + Socket.IO + `@google/genai`).

## Folder Structure

```text
src/
├── app.ts                    # Express app factory (security/transport middleware + /api/v1 mount)
├── server.ts                 # HTTP listener, Socket.IO bootstrap, graceful shutdown
├── config/
│   ├── database.ts           # Singleton PrismaClient, shared requireDb(), readiness checks
│   └── env.ts                # Zod-validated environment schema (all process.env reads live here)
├── routes/
│   └── v1.ts                 # Centralized versioned API v1 router mounting all domain modules
├── core/
│   ├── capacity.ts           # Exact integer gram/ml load evaluation & deterministic heuristic
│   ├── constants.ts          # Locked role sets, active trip statuses, licence ranks
│   ├── crypto.ts             # bcrypt, SHA-256, OTP, HS256 JWT sign/verify with alg check
│   ├── pricing.ts            # Integer BigInt paisa pricing engine (Haversine × 1.3 estimate)
│   └── stateMachines.ts      # Centralized Shipment, Trip, and Payment transition guards
├── middleware/
│   ├── auth.ts               # requireAuth, requireRole, csrfOriginCheck
│   ├── errorHandler.ts       # Maps AppError, ZodError, and Prisma P2002/P2025/P2003 cleanly
│   ├── notFound.ts           # Consistent 404 envelope
│   └── requestId.ts          # Per-request correlation ID
├── modules/                  # Domain feature modules
│   ├── ai/                   # Role-scoped OrbitAI assistant + proposal confirmation
│   ├── auth/                 # Split into routes/controller/service/validation/test
│   ├── drivers/              # Driver registry, eligibility, licence renewal & approval workflow
│   ├── health/               # Liveness & DB readiness checks
│   ├── maintenance/          # Lock/start/complete/inspection release + Dispatcher alerts
│   ├── payments/             # SSLCommerz adapter, verified IPN, COD states, locked refunds
│   ├── pod/                  # Hashed 6-digit OTP, atomic lockout, admin override, invoices
│   ├── reports/              # Overview, ops, fleet, revenue, and driver reports
│   ├── shipments/            # Pricing rates, server quote, booking, public tracking
│   ├── support/              # Customer tickets + public rate-limited contact inquiry endpoint
│   ├── tracking/             # GPS vs SIMULATED telemetry, stale status, customer privacy gate
│   ├── trips/                # Trip builder, FOR UPDATE capacity/assignment locks, exceptions
│   ├── users/                # User status, audit logs, notifications (accurate DB unread count)
│   └── vehicles/             # Vehicle CRUD, eligibility, active-trip protection locks
├── sockets/
│   └── socketServer.ts       # Ticket-authenticated Socket.IO with role-scoped rooms
└── utils/                    # appError, asyncHandler, audit/notifications, logger, pagination, response
```

## Key Architectural Principles

1. **Centralized Environment & DB Access:** All `process.env` reads live in `src/config/env.ts`; all modules share `requireDb()` from `src/config/database.ts`.
2. **Scalable Versioned Routing:** `src/app.ts` only configures middleware and mounts `apiV1Router` from `src/routes/v1.ts`. Future API versions (e.g., `/api/v2`) mount cleanly without modifying middleware setup.
3. **Server Authority & 5 Locked Roles:** Every protected route validates input (Zod), authenticates session cookies/bearer tokens, checks role (`ADMIN`, `DISPATCHER`, `FLEET_MANAGER`, `DRIVER`, `CUSTOMER`), and verifies resource ownership.
4. **Precision & Concurrency:** Integer grams/ml, `BigInt` paisa (serialized as strings), deterministic `SELECT ... FOR UPDATE` row locks, and PostgreSQL partial unique indexes (`prisma/sql/partial_unique_indexes.sql`).
5. **Auditability:** Privileged overrides, licence renewals/approvals, maintenance releases, payments, refunds, and AI proposals record immutable `AuditLog` entries and trigger targeted `Notification` alerts.
6. **Deployment:** Deployed on **Render** (`npm run build` → `npm start`, `trust proxy` enabled, cookie/CORS configured via `WEB_ORIGIN` and `COOKIE_SAME_SITE`).
