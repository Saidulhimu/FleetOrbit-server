import { GoogleGenAI } from '@google/genai';
import {
  ExceptionStatus,
  MaintenanceState,
  ProposalStatus,
  Role,
  ShipmentStatus,
  VehicleState,
} from '@prisma/client';
import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { z } from 'zod';
import { requireDb } from '../../config/database';
import { env } from '../../config/env';
import { ACTIVE_TRIP_STATUSES } from '../../core/constants';
import { suggestLoadDeterministic } from '../../core/capacity';
import { requireAuth, requireAuthUser, type AuthenticatedRequest } from '../../middleware/auth';
import { recordAuditLog } from '../../utils/audit';
import { AppError } from '../../utils/appError';
import { asyncHandler } from '../../utils/asyncHandler';
import { sendSuccess } from '../../utils/response';

const chatSchema = z.object({
  conversationId: z.string().optional(),
  message: z.string().trim().min(1).max(1200),
});

const aiLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 25,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    error: { code: 'RATE_LIMITED', message: 'OrbitAI rate limit reached. Please wait a moment.' },
  },
});

export const aiRouter = Router();

aiRouter.get(
  '/conversations',
  requireAuth,
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const actor = requireAuthUser(req);
    const prisma = requireDb();
    const items = await prisma.aiConversation.findMany({
      where: { userId: actor.id },
      orderBy: { updatedAt: 'desc' },
      take: 25,
    });
    sendSuccess(res, items);
  }),
);

aiRouter.get(
  '/conversations/:id',
  requireAuth,
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const actor = requireAuthUser(req);
    const prisma = requireDb();
    const conversation = await prisma.aiConversation.findFirst({
      where: { id: String(req.params.id), userId: actor.id },
      include: {
        messages: { orderBy: { createdAt: 'asc' } },
        proposals: { orderBy: { createdAt: 'desc' } },
      },
    });
    if (!conversation) {
      throw new AppError({
        statusCode: 404,
        code: 'CONVERSATION_NOT_FOUND',
        message: 'Conversation not found.',
      });
    }
    sendSuccess(res, conversation);
  }),
);

/**
 * BR-20: OrbitAI reads strictly role-scoped live summaries (never mutates records directly).
 * Queries execute in parallel with concise token limits for fast responses.
 */
aiRouter.post(
  '/chat',
  requireAuth,
  aiLimiter,
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const actor = requireAuthUser(req);
    const input = chatSchema.parse(req.body);
    const prisma = requireDb();
    const now = new Date();

    const conversation = input.conversationId
      ? await prisma.aiConversation.findFirst({
          where: { id: input.conversationId, userId: actor.id },
        })
      : await prisma.aiConversation.create({
          data: {
            userId: actor.id,
            role: actor.role,
            title: input.message.slice(0, 60),
          },
        });

    if (!conversation) {
      throw new AppError({
        statusCode: 404,
        code: 'CONVERSATION_NOT_FOUND',
        message: 'Conversation not found.',
      });
    }

    await prisma.aiMessage.create({
      data: { conversationId: conversation.id, sender: 'user', content: input.message },
    });

    let contextSummary = '';
    const toolNames: string[] = [];
    let createdProposal: {
      id: string;
      actionType: string;
      title: string;
      summary: string;
      payload: unknown;
      status: ProposalStatus;
    } | null = null;

    if (actor.role === Role.DISPATCHER || actor.role === Role.ADMIN) {
      const [unassigned, allVehicles, allDrivers, activeTrips, openExceptions] = await Promise.all([
        prisma.shipment.findMany({
          where: { status: ShipmentStatus.CONFIRMED, tripLinks: { none: { releasedAt: null } } },
          select: {
            id: true,
            trackingCode: true,
            weightG: true,
            volumeMl: true,
            pickupCity: true,
            dropoffCity: true,
          },
          take: 15,
        }),
        prisma.vehicle.findMany({
          include: {
            trips: {
              where: { status: { in: [...ACTIVE_TRIP_STATUSES] } },
              select: { code: true },
            },
          },
          take: 25,
        }),
        prisma.driverProfile.findMany({
          include: {
            user: { select: { name: true, isActive: true } },
            trips: {
              where: { status: { in: [...ACTIVE_TRIP_STATUSES] } },
              select: { code: true },
            },
          },
          take: 25,
        }),
        prisma.trip.findMany({
          where: { status: { in: [...ACTIVE_TRIP_STATUSES] } },
          select: { code: true, status: true },
          take: 15,
        }),
        prisma.operationalException.count({ where: { status: ExceptionStatus.OPEN } }),
      ]);

      const availableVehicles = allVehicles.filter(
        (v) => v.state === VehicleState.ACTIVE && v.trips.length === 0,
      );
      const maintVehicles = allVehicles.filter((v) => v.state === VehicleState.IN_MAINTENANCE);
      const busyVehicles = allVehicles.filter((v) => v.trips.length > 0);
      const freeDrivers = allDrivers.filter(
        (d) => d.user.isActive && d.licenceExpiry > now && d.trips.length === 0,
      );
      const expiredDrivers = allDrivers.filter((d) => d.licenceExpiry <= now);

      toolNames.push('dispatchSnapshot', 'fleetStatus', 'driverReadiness');
      contextSummary = [
        `Unassigned confirmed shipments (${unassigned.length}): ${
          unassigned
            .slice(0, 5)
            .map(
              (s) =>
                `${s.trackingCode} ${Math.round(s.weightG / 1000)}kg ${s.pickupCity}->${s.dropoffCity}`,
            )
            .join(', ') || 'none'
        }.`,
        `Ready vehicles (${availableVehicles.length}): ${availableVehicles.map((v) => `${v.name} (${v.regNo})`).join(', ') || 'none'}.`,
        `Vehicles in maintenance (${maintVehicles.length}): ${maintVehicles.map((v) => `${v.name} (${v.regNo})`).join(', ') || 'none'}.`,
        `Busy vehicles on active trips (${busyVehicles.length}): ${busyVehicles.map((v) => `${v.name} on ${v.trips[0]?.code ?? 'trip'}`).join(', ') || 'none'}.`,
        `Active trips (${activeTrips.length}): ${activeTrips.map((t) => `${t.code} [${t.status}]`).join(', ') || 'none'}.`,
        `Free valid drivers (${freeDrivers.length}): ${freeDrivers.map((d) => `${d.user.name} (${d.licenceClass})`).join(', ') || 'none'}.`,
        `Expired-licence drivers (${expiredDrivers.length}): ${expiredDrivers.map((d) => d.user.name).join(', ') || 'none'}.`,
        `Open operational exceptions: ${openExceptions}.`,
      ].join(' ');

      if (
        unassigned.length > 0 &&
        availableVehicles.length > 0 &&
        /\b(assign|dispatch|plan|load|suggest|propose|trip|group|allocate|vehicle)\b/i.test(
          input.message,
        )
      ) {
        const plan = suggestLoadDeterministic(unassigned, availableVehicles);
        toolNames.push('suggestLoad');
        const firstPlan = plan.assignments[0];
        if (firstPlan) {
          createdProposal = await prisma.aiProposal.create({
            data: {
              conversationId: conversation.id,
              userId: actor.id,
              actionType: 'CREATE_DRAFT_TRIP',
              title: `Draft Trip Proposal: ${firstPlan.vehicleName}`,
              summary: `Group ${firstPlan.shipmentIds.length} shipment(s) into ${firstPlan.vehicleName} (${firstPlan.load.weightUtilizationPct}% weight, ${firstPlan.load.volumeUtilizationPct}% volume).`,
              payload: {
                vehicleId: firstPlan.vehicleId,
                shipmentIds: firstPlan.shipmentIds,
              },
              status: ProposalStatus.PENDING,
            },
          });
          contextSummary += ` Deterministic load proposal: ${createdProposal.summary}`;
        }
      }
    } else if (actor.role === Role.FLEET_MANAGER) {
      const [vehicles, openMaint, drivers, openExceptions] = await Promise.all([
        prisma.vehicle.findMany({
          select: {
            name: true,
            regNo: true,
            state: true,
            odometerKm: true,
            nextServiceOdoKm: true,
            nextServiceDate: true,
            insuranceExpiry: true,
            registrationExpiry: true,
          },
          take: 25,
        }),
        prisma.maintenance.findMany({
          where: {
            state: {
              in: [
                MaintenanceState.REPORTED,
                MaintenanceState.SCHEDULED,
                MaintenanceState.IN_PROGRESS,
              ],
            },
          },
          include: { vehicle: { select: { name: true } } },
          take: 15,
        }),
        prisma.driverProfile.findMany({
          include: { user: { select: { name: true } } },
          take: 25,
        }),
        prisma.operationalException.count({ where: { status: ExceptionStatus.OPEN } }),
      ]);

      const inMaint = vehicles.filter((v) => v.state === VehicleState.IN_MAINTENANCE);
      const overdue = vehicles.filter(
        (v) =>
          (v.nextServiceDate !== null && v.nextServiceDate <= now) ||
          (v.nextServiceOdoKm !== null && v.odometerKm >= v.nextServiceOdoKm),
      );
      const missingDocs = vehicles.filter(
        (v) => v.insuranceExpiry === null || v.registrationExpiry === null,
      );
      const expiredDrivers = drivers.filter((d) => d.licenceExpiry <= now);
      const soonDrivers = drivers.filter((d) => {
        const days = Math.ceil((d.licenceExpiry.getTime() - now.getTime()) / (1000 * 60 * 60 * 24));
        return days > 0 && days <= 30;
      });

      toolNames.push('maintenanceSnapshot', 'licenceCompliance');
      contextSummary = [
        `Total vehicles: ${vehicles.length}. Locked in maintenance (${inMaint.length}): ${inMaint.map((v) => `${v.name} (${v.regNo})`).join(', ') || 'none'}.`,
        `Overdue services (${overdue.length}): ${overdue.map((v) => v.name).join(', ') || 'none'}.`,
        `Vehicles missing insurance or registration expiry (${missingDocs.length}): ${missingDocs.map((v) => v.name).join(', ') || 'none'}.`,
        `Open maintenance tickets (${openMaint.length}): ${openMaint.map((m) => `${m.vehicle.name} [${m.state} ${m.type}]`).join(', ') || 'none'}.`,
        `Expired licences (${expiredDrivers.length}): ${expiredDrivers.map((d) => d.user.name).join(', ') || 'none'}. Expiring within 30 days (${soonDrivers.length}).`,
        `Open operational exceptions: ${openExceptions}.`,
      ].join(' ');
    } else if (actor.role === Role.CUSTOMER) {
      const myShipments = await prisma.shipment.findMany({
        where: { customerId: actor.id },
        select: {
          trackingCode: true,
          status: true,
          pickupCity: true,
          dropoffCity: true,
          paymentStatus: true,
          deliveredAt: true,
        },
        orderBy: { createdAt: 'desc' },
        take: 10,
      });
      toolNames.push('listMyShipments');
      contextSummary =
        myShipments.length === 0
          ? 'You currently have no shipments.'
          : `Your recent shipments (${myShipments.length}): ${myShipments.map((s) => `${s.trackingCode} [${s.status}, ${s.pickupCity}->${s.dropoffCity}, payment: ${s.paymentStatus}]`).join('; ')}.`;
    } else {
      const [activeTrips, driverProfile] = await Promise.all([
        prisma.trip.findMany({
          where: {
            driverId: actor.driverProfileId ?? '__none__',
            status: { in: [...ACTIVE_TRIP_STATUSES] },
          },
          select: {
            code: true,
            status: true,
            vehicle: { select: { name: true, regNo: true, odometerKm: true } },
            shipments: {
              where: { releasedAt: null },
              select: { shipment: { select: { trackingCode: true, status: true } } },
            },
          },
        }),
        actor.driverProfileId
          ? prisma.driverProfile.findUnique({
              where: { id: actor.driverProfileId },
              select: { licenceClass: true, licenceExpiry: true, dutyState: true },
            })
          : Promise.resolve(null),
      ]);

      toolNames.push('listAssignedTrips', 'driverLicence');
      contextSummary = [
        activeTrips.length === 0
          ? 'You currently have no active trip assignment.'
          : `Active trip: ${activeTrips
              .map(
                (t) =>
                  `${t.code} [${t.status}], vehicle: ${t.vehicle ? `${t.vehicle.name} (${t.vehicle.odometerKm} km)` : 'pending'}, loads: ${t.shipments.map((l) => `${l.shipment.trackingCode}:${l.shipment.status}`).join(', ')}`,
              )
              .join('; ')}.`,
        driverProfile
          ? `Your licence: ${driverProfile.licenceClass}, expires ${driverProfile.licenceExpiry.toISOString().slice(0, 10)}, duty: ${driverProfile.dutyState}.`
          : 'No driver licence profile linked yet.',
      ].join(' ');
    }

    let replyText = contextSummary;

    if (env.GEMINI_API_KEY) {
      try {
        const ai = new GoogleGenAI({ apiKey: env.GEMINI_API_KEY });
        const result = await ai.models.generateContent({
          model: env.GEMINI_MODEL,
          config: {
            maxOutputTokens: 260,
            temperature: 0.2,
          },
          contents: [
            {
              role: 'user',
              parts: [
                {
                  text: `You are OrbitAI for Fleet Orbit (${actor.role}). Answer clearly and concisely in 2-4 short sentences using ONLY the verified live context below. Do not say you lack access to facts present in the context. Never claim to mutate records directly. Verified context: ${contextSummary}\nUser question: ${input.message}`,
                },
              ],
            },
          ],
        });
        replyText = result.text?.trim() || contextSummary;
      } catch {
        replyText = `Verified live snapshot: ${contextSummary}`;
      }
    }

    const [aiMessage] = await Promise.all([
      prisma.aiMessage.create({
        data: {
          conversationId: conversation.id,
          sender: 'assistant',
          content: replyText,
          toolCalls: toolNames,
        },
      }),
      recordAuditLog(prisma, {
        actorId: actor.id,
        action: 'AI_CHAT_QUERY',
        resourceType: 'AiConversation',
        resourceId: conversation.id,
        metadata: { role: actor.role, tools: toolNames },
      }),
    ]);

    sendSuccess(res, {
      conversationId: conversation.id,
      message: aiMessage,
      proposal: createdProposal,
      aiGenerated: Boolean(env.GEMINI_API_KEY),
    });
  }),
);

aiRouter.post(
  '/proposals/:id/confirm',
  requireAuth,
  aiLimiter,
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const actor = requireAuthUser(req);
    const id = String(req.params.id);
    const prisma = requireDb();

    const updatedCount = await prisma.aiProposal.updateMany({
      where: { id, userId: actor.id, status: ProposalStatus.PENDING },
      data: { status: ProposalStatus.CONFIRMED, confirmedAt: new Date() },
    });

    if (updatedCount.count === 0) {
      const existing = await prisma.aiProposal.findUnique({ where: { id } });
      if (!existing || existing.userId !== actor.id) {
        throw new AppError({
          statusCode: 404,
          code: 'PROPOSAL_NOT_FOUND',
          message: 'Proposal not found.',
        });
      }
      throw new AppError({
        statusCode: 409,
        code: 'PROPOSAL_ALREADY_PROCESSED',
        message: 'Proposal is no longer pending.',
      });
    }

    const updated = await prisma.aiProposal.findUnique({ where: { id } });

    await recordAuditLog(prisma, {
      actorId: actor.id,
      action: 'AI_PROPOSAL_CONFIRMED',
      resourceType: 'AiProposal',
      resourceId: id,
      metadata: { actionType: updated?.actionType ?? 'UNKNOWN' },
    });

    sendSuccess(res, {
      proposal: updated,
      message:
        'Proposal confirmed. Execute the trip creation in Dispatch Board so full transactional validation runs.',
    });
  }),
);
