import { Role } from '@prisma/client';
import { Router, type Response } from 'express';
import { z } from 'zod';
import { requireDb } from '../../config/database';
import { env } from '../../config/env';
import {
  requireAuth,
  requireAuthUser,
  requireRole,
  type AuthenticatedRequest,
} from '../../middleware/auth';
import { AppError } from '../../utils/appError';
import { asyncHandler } from '../../utils/asyncHandler';
import { sendSuccess } from '../../utils/response';
import { runBoundedAgent } from './agent';
import { completeWithGateway } from './gateway';
import {
  assertPersistentAiQuota,
  buildAgentCacheKey,
  getCachedAgentResult,
  hashAgentInput,
  recordAgentAuditRun,
  setCachedAgentResult,
} from './quota';
import { gatherCustomerStatusFacts } from './tools/customerStatus.tool';
import { gatherDispatchFitFacts } from './tools/dispatchFit.tool';
import { gatherMaintenanceBriefFacts } from './tools/maintenanceBrief.tool';

const dispatchFitSchema = z.object({
  shipmentIds: z.array(z.string().min(1)).max(25).optional(),
});

const customerStatusSchema = z.object({
  shipmentId: z.string().min(1),
});

export const agentsRouter = Router();

function handleQuotaHeaders(res: Response, error: unknown): never {
  if (
    error instanceof AppError &&
    error.statusCode === 429 &&
    typeof error.details === 'object' &&
    error.details !== null &&
    'retryAfterSeconds' in error.details
  ) {
    const secs = Number((error.details as { retryAfterSeconds?: unknown }).retryAfterSeconds);
    if (Number.isFinite(secs) && secs > 0) {
      res.setHeader('Retry-After', String(Math.ceil(secs)));
    }
  }
  throw error;
}

/**
 * Core Agent 1 — Dispatch & Load Fit Agent (DISPATCHER / ADMIN)
 * Read-only recommendation; actual assignment runs through existing transactional POST /trips/:id/assign.
 */
agentsRouter.post(
  '/dispatch-fit',
  requireAuth,
  requireRole(Role.ADMIN, Role.DISPATCHER),
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const actor = requireAuthUser(req);
    const input = dispatchFitSchema.parse(req.body ?? {});
    const prisma = requireDb();

    const factsResult = await gatherDispatchFitFacts(prisma, input.shipmentIds);
    const inputHash = hashAgentInput({ shipmentIds: input.shipmentIds ?? [] });
    const cacheKey = buildAgentCacheKey({
      userId: actor.id,
      agent: 'dispatch-fit',
      inputHash,
      dataVersion: factsResult.dataVersion,
    });

    res.setHeader('Cache-Control', 'private, no-store');

    const cached = getCachedAgentResult<Record<string, unknown>>(cacheKey);
    if (cached) {
      sendSuccess(res, { ...cached, cached: true });
      return;
    }

    try {
      await assertPersistentAiQuota(prisma, actor.id);
    } catch (error) {
      handleQuotaHeaders(res, error);
    }

    const result = await runBoundedAgent({
      task: 'Recommend the best eligible vehicle and driver pair for the load using exact remaining capacity and explain why excluded vehicles were rejected. Never invent capacity or guarantee arrival times.',
      emptySummary: 'No confirmed unassigned shipments are waiting in the queue.',
      fallbackSummary: 'AI summary unavailable — showing verified capacity and eligibility checks.',
      read: async () => factsResult.evidence,
      complete: (system, data) => completeWithGateway(system, data, env),
    });

    await recordAgentAuditRun(prisma, {
      actorId: actor.id,
      agent: 'dispatch-fit',
      inputHash,
      result,
      requestId: typeof res.locals.requestId === 'string' ? res.locals.requestId : undefined,
    });

    const responsePayload = {
      ...result,
      agent: 'dispatch-fit',
      meta: {
        totalWeightKg: factsResult.totalWeightKg,
        totalVolumeL: factsResult.totalVolumeL,
        shipmentCount: factsResult.shipmentCount,
        eligibleCount: factsResult.eligibleCount,
        excludedCount: factsResult.excludedCount,
        topMatch: factsResult.topMatch,
        eligibleVehicles: factsResult.eligibleVehicles,
        excludedVehicles: factsResult.excludedVehicles,
      },
    };

    setCachedAgentResult(cacheKey, responsePayload);
    sendSuccess(res, responsePayload);
  }),
);

/**
 * Core Agent 2 — Maintenance & Exception Brief Agent (FLEET_MANAGER / ADMIN)
 * Internal checklist & missing-data summary only. Never certifies roadworthiness or safety.
 */
agentsRouter.post(
  '/maintenance-brief',
  requireAuth,
  requireRole(Role.ADMIN, Role.FLEET_MANAGER),
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const actor = requireAuthUser(req);
    const prisma = requireDb();

    const factsResult = await gatherMaintenanceBriefFacts(prisma);
    const inputHash = hashAgentInput({ scope: 'fleet-readiness' });
    const cacheKey = buildAgentCacheKey({
      userId: actor.id,
      agent: 'maintenance-brief',
      inputHash,
      dataVersion: factsResult.dataVersion,
    });

    res.setHeader('Cache-Control', 'private, no-store');

    const cached = getCachedAgentResult<Record<string, unknown>>(cacheKey);
    if (cached) {
      sendSuccess(res, { ...cached, cached: true });
      return;
    }

    try {
      await assertPersistentAiQuota(prisma, actor.id);
    } catch (error) {
      handleQuotaHeaders(res, error);
    }

    const result = await runBoundedAgent({
      task: 'Draft a concise prioritized internal maintenance and exception checklist and flag recorded missing information. NEVER declare any vehicle roadworthy or make safety guarantees; authorized staff decides.',
      emptySummary: 'All vehicles, driver licences, and active shipments are currently clear.',
      fallbackSummary:
        'AI summary unavailable — showing verified overdue, missing-data, and exception records.',
      read: async () => factsResult.evidence,
      complete: (system, data) => completeWithGateway(system, data, env),
    });

    await recordAgentAuditRun(prisma, {
      actorId: actor.id,
      agent: 'maintenance-brief',
      inputHash,
      result,
      requestId: typeof res.locals.requestId === 'string' ? res.locals.requestId : undefined,
    });

    const responsePayload = {
      ...result,
      agent: 'maintenance-brief',
      disclaimer:
        'Internal checklist only — does not certify roadworthiness or safety. Authorized staff decides.',
      meta: factsResult.counts,
    };

    setCachedAgentResult(cacheKey, responsePayload);
    sendSuccess(res, responsePayload);
  }),
);

/**
 * Stretch Agent — Customer Delivery Status Brief (CUSTOMER owner only)
 * Zero exact addresses, phones, emails, or GPS coordinates sent to external models.
 */
agentsRouter.post(
  '/delivery-status',
  requireAuth,
  requireRole(Role.CUSTOMER),
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const actor = requireAuthUser(req);
    const input = customerStatusSchema.parse(req.body ?? {});
    const prisma = requireDb();

    const factsResult = await gatherCustomerStatusFacts(prisma, {
      shipmentId: input.shipmentId,
      customerId: actor.id,
    });

    const inputHash = hashAgentInput({ shipmentId: input.shipmentId });
    const cacheKey = buildAgentCacheKey({
      userId: actor.id,
      agent: 'delivery-status',
      inputHash,
      dataVersion: factsResult.dataVersion,
    });

    res.setHeader('Cache-Control', 'private, no-store');

    const cached = getCachedAgentResult<Record<string, unknown>>(cacheKey);
    if (cached) {
      sendSuccess(res, { ...cached, cached: true });
      return;
    }

    try {
      await assertPersistentAiQuota(prisma, actor.id);
    } catch (error) {
      handleQuotaHeaders(res, error);
    }

    const result = await runBoundedAgent({
      task: 'Summarize the shipment delivery progress and proof-of-delivery status clearly for the customer. Never invent ETAs, signatures, GPS positions, or addresses.',
      emptySummary: 'No tracking events recorded for this shipment yet.',
      fallbackSummary: 'Showing verified shipment milestone records.',
      read: async () => factsResult.evidence,
      complete: (system, data) => completeWithGateway(system, data, env),
    });

    await recordAgentAuditRun(prisma, {
      actorId: actor.id,
      agent: 'delivery-status',
      inputHash,
      result,
      requestId: typeof res.locals.requestId === 'string' ? res.locals.requestId : undefined,
    });

    const responsePayload = {
      ...result,
      agent: 'delivery-status',
      meta: {
        trackingCode: factsResult.trackingCode,
        status: factsResult.status,
      },
    };

    setCachedAgentResult(cacheKey, responsePayload);
    sendSuccess(res, responsePayload);
  }),
);
