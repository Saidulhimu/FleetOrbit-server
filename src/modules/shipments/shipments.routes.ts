import { PaymentMethod, PaymentStatus, Role, ServiceType, ShipmentStatus } from '@prisma/client';
import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { z } from 'zod';
import { getPrismaClient } from '../../config/database';
import { generateTrackingCode } from '../../core/crypto';
import { calculateQuote } from '../../core/pricing';
import { assertShipmentTransition } from '../../core/stateMachines';
import {
  requireAuth,
  requireAuthUser,
  requireRole,
  type AuthenticatedRequest,
} from '../../middleware/auth';
import { recordAuditLog } from '../../utils/audit';
import { AppError } from '../../utils/appError';
import { asyncHandler } from '../../utils/asyncHandler';
import { paginationQuerySchema, toSkipTake } from '../../utils/pagination';
import { sendSuccess } from '../../utils/response';

function requireDb() {
  const prisma = getPrismaClient();
  if (!prisma) {
    throw new AppError({
      statusCode: 503,
      code: 'DATABASE_NOT_CONFIGURED',
      message: 'Database is not configured yet.',
    });
  }
  return prisma;
}

const geoPointSchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
});

const quoteSchema = z.object({
  serviceType: z.nativeEnum(ServiceType).default(ServiceType.STANDARD),
  pickup: geoPointSchema,
  dropoff: geoPointSchema,
  weightG: z.number().int().positive().max(50_000_000),
  volumeMl: z.number().int().positive().max(100_000_000),
});

const createShipmentSchema = quoteSchema.extend({
  pickupAddress: z.string().trim().min(4).max(300),
  pickupCity: z.string().trim().min(2).max(80),
  dropoffAddress: z.string().trim().min(4).max(300),
  dropoffCity: z.string().trim().min(2).max(80),
  receiverName: z.string().trim().min(2).max(100),
  receiverPhone: z.string().trim().min(7).max(24),
  description: z.string().trim().min(3).max(500),
  packageCount: z.number().int().positive().max(1000).default(1),
  specialNotes: z.string().trim().max(400).optional(),
  paymentMethod: z.nativeEnum(PaymentMethod).default(PaymentMethod.COD),
  requestedDate: z.string().datetime().optional(),
});

const updateShipmentSchema = z.object({
  pickupAddress: z.string().trim().min(4).max(300).optional(),
  dropoffAddress: z.string().trim().min(4).max(300).optional(),
  receiverName: z.string().trim().min(2).max(100).optional(),
  receiverPhone: z.string().trim().min(7).max(24).optional(),
  description: z.string().trim().min(3).max(500).optional(),
  specialNotes: z.string().trim().max(400).nullable().optional(),
  weightG: z.number().int().positive().max(50_000_000).optional(),
  volumeMl: z.number().int().positive().max(100_000_000).optional(),
  packageCount: z.number().int().positive().max(1000).optional(),
});

const cancelShipmentSchema = z.object({
  reason: z.string().trim().min(3).max(300),
});

const transitionShipmentSchema = z.object({
  toStatus: z.nativeEnum(ShipmentStatus),
  reason: z.string().trim().min(3).max(300).optional(),
});

const listShipmentsQuerySchema = paginationQuerySchema.extend({
  status: z.nativeEnum(ShipmentStatus).optional(),
  unassignedOnly: z.enum(['true', 'false']).optional(),
});

const createPricingSchema = z.object({
  name: z.string().trim().min(2).max(100),
  serviceType: z.nativeEnum(ServiceType),
  baseFeePaisa: z.union([z.number().int().min(0), z.string().regex(/^\d+$/)]),
  perKmPaisa: z.union([z.number().int().min(0), z.string().regex(/^\d+$/)]),
  perKgPaisa: z.union([z.number().int().min(0), z.string().regex(/^\d+$/)]),
  dimDivisorMl: z.number().int().min(1).max(100).default(5),
});

const updatePricingSchema = createPricingSchema.partial().extend({
  isActive: z.boolean().optional(),
});

const publicTrackLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: { code: 'RATE_LIMITED', message: 'Too many tracking requests.' } },
});

async function getActiveRate(serviceType: ServiceType) {
  const prisma = requireDb();
  const rate = await prisma.pricingRate.findFirst({
    where: { serviceType, isActive: true },
    orderBy: { effectiveFrom: 'desc' },
  });

  if (!rate) {
    throw new AppError({
      statusCode: 503,
      code: 'PRICING_RATE_MISSING',
      message: `No active pricing rate configured for ${serviceType}.`,
    });
  }

  return rate;
}

export const pricingRouter = Router();

pricingRouter.get(
  '/',
  asyncHandler(async (_req, res) => {
    const prisma = requireDb();
    const rates = await prisma.pricingRate.findMany({ orderBy: { createdAt: 'desc' } });
    res.set('Cache-Control', 'public, max-age=60, s-maxage=300, stale-while-revalidate=600');
    sendSuccess(res, rates);
  }),
);

pricingRouter.post(
  '/',
  requireAuth,
  requireRole(Role.ADMIN),
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const actor = requireAuthUser(req);
    const input = createPricingSchema.parse(req.body);
    const prisma = requireDb();

    const rate = await prisma.$transaction(async (tx) => {
      await tx.pricingRate.updateMany({
        where: { serviceType: input.serviceType, isActive: true },
        data: { isActive: false, effectiveTo: new Date() },
      });

      const created = await tx.pricingRate.create({
        data: {
          name: input.name,
          serviceType: input.serviceType,
          baseFeePaisa: BigInt(input.baseFeePaisa),
          perKmPaisa: BigInt(input.perKmPaisa),
          perKgPaisa: BigInt(input.perKgPaisa),
          dimDivisorMl: input.dimDivisorMl,
          currency: 'BDT',
          isActive: true,
          createdById: actor.id,
        },
      });

      await recordAuditLog(tx, {
        actorId: actor.id,
        action: 'PRICING_RATE_CREATED',
        resourceType: 'PricingRate',
        resourceId: created.id,
        metadata: { serviceType: input.serviceType, name: input.name },
      });

      return created;
    });

    sendSuccess(res, rate, 201);
  }),
);

pricingRouter.patch(
  '/:id',
  requireAuth,
  requireRole(Role.ADMIN),
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const actor = requireAuthUser(req);
    const id = String(req.params.id);
    const input = updatePricingSchema.parse(req.body);
    const prisma = requireDb();

    const updated = await prisma.$transaction(async (tx) => {
      const rate = await tx.pricingRate.update({
        where: { id },
        data: {
          name: input.name,
          baseFeePaisa: input.baseFeePaisa !== undefined ? BigInt(input.baseFeePaisa) : undefined,
          perKmPaisa: input.perKmPaisa !== undefined ? BigInt(input.perKmPaisa) : undefined,
          perKgPaisa: input.perKgPaisa !== undefined ? BigInt(input.perKgPaisa) : undefined,
          dimDivisorMl: input.dimDivisorMl,
          isActive: input.isActive,
        },
      });

      await recordAuditLog(tx, {
        actorId: actor.id,
        action: 'PRICING_RATE_UPDATED',
        resourceType: 'PricingRate',
        resourceId: id,
      });

      return rate;
    });

    sendSuccess(res, updated);
  }),
);

export const shipmentsRouter = Router();

shipmentsRouter.post(
  '/quote',
  requireAuth,
  asyncHandler(async (req, res) => {
    const input = quoteSchema.parse(req.body);
    const rate = await getActiveRate(input.serviceType);
    const quote = calculateQuote({
      pickup: input.pickup,
      dropoff: input.dropoff,
      weightG: input.weightG,
      volumeMl: input.volumeMl,
      rate,
    });

    sendSuccess(res, {
      ...quote,
      expiresAt: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
    });
  }),
);

shipmentsRouter.post(
  '/',
  requireAuth,
  requireRole(Role.CUSTOMER, Role.ADMIN),
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const actor = requireAuthUser(req);
    const input = createShipmentSchema.parse(req.body);
    const rate = await getActiveRate(input.serviceType);
    const quote = calculateQuote({
      pickup: input.pickup,
      dropoff: input.dropoff,
      weightG: input.weightG,
      volumeMl: input.volumeMl,
      rate,
    });

    const isCod = input.paymentMethod === PaymentMethod.COD;
    const initialStatus = isCod ? ShipmentStatus.CONFIRMED : ShipmentStatus.PENDING_PAYMENT;
    const initialPaymentStatus = isCod ? PaymentStatus.COD_DUE : PaymentStatus.UNPAID;

    const prisma = requireDb();
    const shipment = await prisma.$transaction(async (tx) => {
      const created = await tx.shipment.create({
        data: {
          trackingCode: generateTrackingCode(),
          customerId: actor.id,
          serviceType: input.serviceType,
          status: initialStatus,
          paymentMethod: input.paymentMethod,
          paymentStatus: initialPaymentStatus,
          pickupAddress: input.pickupAddress,
          pickupCity: input.pickupCity,
          pickupLat: input.pickup.lat,
          pickupLng: input.pickup.lng,
          dropoffAddress: input.dropoffAddress,
          dropoffCity: input.dropoffCity,
          dropoffLat: input.dropoff.lat,
          dropoffLng: input.dropoff.lng,
          receiverName: input.receiverName,
          receiverPhone: input.receiverPhone,
          description: input.description,
          packageCount: input.packageCount,
          weightG: input.weightG,
          volumeMl: input.volumeMl,
          specialNotes: input.specialNotes ?? null,
          pricePaisa: quote.totalPaisa,
          currency: 'BDT',
          pricingSnapshot: quote.snapshot,
          estimatedDistM: quote.estimatedDistanceM,
          billableWeightG: quote.billableWeightG,
          requestedDate: input.requestedDate ? new Date(input.requestedDate) : null,
        },
      });

      await tx.shipmentStatusEvent.create({
        data: {
          shipmentId: created.id,
          fromStatus: null,
          toStatus: initialStatus,
          actorId: actor.id,
          reason: isCod
            ? 'Booking confirmed with COD due'
            : 'Booking created awaiting payment verification',
        },
      });

      return created;
    });

    sendSuccess(res, shipment, 201);
  }),
);

shipmentsRouter.get(
  '/',
  requireAuth,
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const actor = requireAuthUser(req);
    const prisma = requireDb();
    const query = listShipmentsQuerySchema.parse(req.query);
    const { skip, take } = toSkipTake(query);

    if (actor.role === Role.FLEET_MANAGER) {
      throw new AppError({
        statusCode: 403,
        code: 'FORBIDDEN',
        message: 'Fleet Managers cannot access full customer shipment records.',
      });
    }

    const where = {
      ...(actor.role === Role.CUSTOMER ? { customerId: actor.id } : {}),
      ...(actor.role === Role.DRIVER
        ? {
            tripLinks: {
              some: {
                releasedAt: null,
                trip: { driverId: actor.driverProfileId ?? '__none__' },
              },
            },
          }
        : {}),
      ...(query.status ? { status: query.status } : {}),
      ...(query.unassignedOnly === 'true'
        ? { status: ShipmentStatus.CONFIRMED, tripLinks: { none: { releasedAt: null } } }
        : {}),
      ...(query.search
        ? {
            OR: [
              { trackingCode: { contains: query.search, mode: 'insensitive' as const } },
              { receiverName: { contains: query.search, mode: 'insensitive' as const } },
              { dropoffCity: { contains: query.search, mode: 'insensitive' as const } },
            ],
          }
        : {}),
    };

    const [items, total] = await Promise.all([
      prisma.shipment.findMany({
        where,
        include: {
          customer: { select: { id: true, name: true, email: true } },
          tripLinks: {
            where: { releasedAt: null },
            include: { trip: { select: { id: true, code: true, status: true } } },
          },
          pod: {
            select: { id: true, deliveredAt: true, receiverName: true, overrideReason: true },
          },
        },
        orderBy: { createdAt: query.sortOrder },
        skip,
        take,
      }),
      prisma.shipment.count({ where }),
    ]);

    sendSuccess(res, items, 200, { page: query.page, limit: query.limit, total });
  }),
);

shipmentsRouter.get(
  '/:id',
  requireAuth,
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const actor = requireAuthUser(req);
    const prisma = requireDb();
    const id = String(req.params.id);

    const shipment = await prisma.shipment.findUnique({
      where: { id },
      include: {
        customer: { select: { id: true, name: true, email: true, phone: true } },
        statusEvents: {
          orderBy: { createdAt: 'desc' },
          include: { actor: { select: { id: true, name: true, role: true } } },
        },
        tripLinks: {
          where: { releasedAt: null },
          include: {
            trip: {
              select: {
                id: true,
                code: true,
                status: true,
                driverId: true,
                vehicle: { select: { id: true, regNo: true, name: true } },
              },
            },
          },
        },
        pod: true,
        payments: { orderBy: { createdAt: 'desc' } },
      },
    });

    if (!shipment) {
      throw new AppError({
        statusCode: 404,
        code: 'SHIPMENT_NOT_FOUND',
        message: 'Shipment not found.',
      });
    }

    if (actor.role === Role.FLEET_MANAGER) {
      throw new AppError({
        statusCode: 403,
        code: 'FORBIDDEN',
        message: 'Fleet Managers cannot access full customer shipment records.',
      });
    }

    if (actor.role === Role.CUSTOMER && shipment.customerId !== actor.id) {
      throw new AppError({
        statusCode: 404,
        code: 'SHIPMENT_NOT_FOUND',
        message: 'Shipment not found.',
      });
    }

    if (actor.role === Role.DRIVER) {
      const assignedToDriver = shipment.tripLinks.some(
        (link) => link.trip.driverId === actor.driverProfileId,
      );
      if (!assignedToDriver) {
        throw new AppError({
          statusCode: 403,
          code: 'FORBIDDEN',
          message: 'Not assigned to this shipment.',
        });
      }
    }

    sendSuccess(res, shipment);
  }),
);

shipmentsRouter.patch(
  '/:id',
  requireAuth,
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const actor = requireAuthUser(req);
    const prisma = requireDb();
    const id = String(req.params.id);
    const input = updateShipmentSchema.parse(req.body);

    const existing = await prisma.shipment.findUnique({ where: { id } });
    if (!existing) {
      throw new AppError({
        statusCode: 404,
        code: 'SHIPMENT_NOT_FOUND',
        message: 'Shipment not found.',
      });
    }

    if (actor.role === Role.DRIVER || actor.role === Role.FLEET_MANAGER) {
      throw new AppError({
        statusCode: 403,
        code: 'FORBIDDEN',
        message: 'You do not have permission to modify shipment details.',
      });
    }

    if (actor.role === Role.CUSTOMER && existing.customerId !== actor.id) {
      throw new AppError({
        statusCode: 404,
        code: 'SHIPMENT_NOT_FOUND',
        message: 'Shipment not found.',
      });
    }

    if (
      actor.role === Role.CUSTOMER &&
      existing.status !== ShipmentStatus.PENDING_PAYMENT &&
      existing.status !== ShipmentStatus.CONFIRMED
    ) {
      throw new AppError({
        statusCode: 409,
        code: 'SHIPMENT_EDIT_LOCKED',
        message: 'Customers can only edit a shipment before it is assigned to a trip.',
      });
    }

    // BR-14: Weight and volume of an assigned shipment are locked.
    const dimensionsChanged = input.weightG !== undefined || input.volumeMl !== undefined;
    if (
      dimensionsChanged &&
      existing.status !== ShipmentStatus.PENDING_PAYMENT &&
      existing.status !== ShipmentStatus.CONFIRMED
    ) {
      throw new AppError({
        statusCode: 409,
        code: 'SHIPMENT_DIMENSIONS_LOCKED',
        message: 'Unassign the shipment from its trip before modifying weight or volume.',
      });
    }

    const updated = await prisma.shipment.update({ where: { id }, data: input });
    sendSuccess(res, updated);
  }),
);

shipmentsRouter.post(
  '/:id/cancel',
  requireAuth,
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const actor = requireAuthUser(req);
    const prisma = requireDb();
    const id = String(req.params.id);
    const input = cancelShipmentSchema.parse(req.body);

    const existing = await prisma.shipment.findUnique({ where: { id } });
    if (!existing) {
      throw new AppError({
        statusCode: 404,
        code: 'SHIPMENT_NOT_FOUND',
        message: 'Shipment not found.',
      });
    }

    if (actor.role === Role.CUSTOMER) {
      if (existing.customerId !== actor.id) {
        throw new AppError({
          statusCode: 404,
          code: 'SHIPMENT_NOT_FOUND',
          message: 'Shipment not found.',
        });
      }
      if (
        existing.status !== ShipmentStatus.PENDING_PAYMENT &&
        existing.status !== ShipmentStatus.CONFIRMED
      ) {
        throw new AppError({
          statusCode: 409,
          code: 'CUSTOMER_CANCEL_LOCKED',
          message: 'Assigned shipments cannot be cancelled directly. Please contact dispatch.',
        });
      }
    } else if (actor.role !== Role.ADMIN && actor.role !== Role.DISPATCHER) {
      throw new AppError({
        statusCode: 403,
        code: 'FORBIDDEN',
        message: 'Not permitted to cancel this shipment.',
      });
    }

    assertShipmentTransition(existing.status, ShipmentStatus.CANCELLED);

    const updated = await prisma.$transaction(async (tx) => {
      const shipment = await tx.shipment.update({
        where: { id },
        data: {
          status: ShipmentStatus.CANCELLED,
          cancelledAt: new Date(),
          cancelReason: input.reason,
          ...(existing.paymentStatus === PaymentStatus.COD_DUE
            ? { paymentStatus: PaymentStatus.COD_CANCELLED }
            : {}),
        },
      });

      await tx.tripShipment.updateMany({
        where: { shipmentId: id, releasedAt: null },
        data: { releasedAt: new Date(), releasedReason: 'Shipment cancelled' },
      });

      await tx.shipmentStatusEvent.create({
        data: {
          shipmentId: id,
          fromStatus: existing.status,
          toStatus: ShipmentStatus.CANCELLED,
          actorId: actor.id,
          reason: input.reason,
        },
      });

      if (actor.role !== Role.CUSTOMER) {
        await recordAuditLog(tx, {
          actorId: actor.id,
          action: 'SHIPMENT_CANCELLED_BY_STAFF',
          resourceType: 'Shipment',
          resourceId: id,
          reason: input.reason,
        });
      }

      return shipment;
    });

    sendSuccess(res, updated);
  }),
);

shipmentsRouter.post(
  '/:id/status',
  requireAuth,
  requireRole(Role.ADMIN, Role.DISPATCHER, Role.DRIVER),
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const actor = requireAuthUser(req);
    const prisma = requireDb();
    const id = String(req.params.id);
    const input = transitionShipmentSchema.parse(req.body);

    // BR-10: Normal DELIVERED transition MUST go through POD verification.
    if (input.toStatus === ShipmentStatus.DELIVERED) {
      throw new AppError({
        statusCode: 422,
        code: 'POD_VERIFICATION_REQUIRED',
        message: 'Shipments must be marked DELIVERED through the OTP/POD verification endpoint.',
      });
    }

    const existing = await prisma.shipment.findUnique({
      where: { id },
      include: {
        tripLinks: {
          where: { releasedAt: null },
          include: { trip: { select: { driverId: true } } },
        },
      },
    });
    if (!existing) {
      throw new AppError({
        statusCode: 404,
        code: 'SHIPMENT_NOT_FOUND',
        message: 'Shipment not found.',
      });
    }

    if (actor.role === Role.DRIVER) {
      const assigned = existing.tripLinks.some(
        (link) => link.trip.driverId === actor.driverProfileId,
      );
      if (!assigned) {
        throw new AppError({
          statusCode: 403,
          code: 'FORBIDDEN',
          message: 'Drivers can only update shipments assigned to their active trip.',
        });
      }
      const driverAllowedStatuses = new Set<ShipmentStatus>([
        ShipmentStatus.PICKED_UP,
        ShipmentStatus.IN_TRANSIT,
        ShipmentStatus.OUT_FOR_DELIVERY,
        ShipmentStatus.FAILED_ATTEMPT,
      ]);
      if (!driverAllowedStatuses.has(input.toStatus)) {
        throw new AppError({
          statusCode: 403,
          code: 'FORBIDDEN',
          message: `Drivers cannot transition a shipment to ${input.toStatus}.`,
        });
      }
    }

    assertShipmentTransition(existing.status, input.toStatus);

    const updated = await prisma.$transaction(async (tx) => {
      const shipment = await tx.shipment.update({
        where: { id },
        data: { status: input.toStatus },
      });

      await tx.shipmentStatusEvent.create({
        data: {
          shipmentId: id,
          fromStatus: existing.status,
          toStatus: input.toStatus,
          actorId: actor.id,
          reason: input.reason ?? null,
        },
      });

      return shipment;
    });

    sendSuccess(res, updated);
  }),
);

export const publicTrackRouter = Router();

/**
 * BR-18: Public tracking never exposes full street addresses, receiver phone,
 * driver phone, internal notes, or unrelated shipments.
 */
publicTrackRouter.get(
  '/:trackingCode',
  publicTrackLimiter,
  asyncHandler(async (req, res) => {
    const prisma = requireDb();
    const trackingCode = String(req.params.trackingCode).trim().toUpperCase();

    const shipment = await prisma.shipment.findUnique({
      where: { trackingCode },
      select: {
        trackingCode: true,
        status: true,
        serviceType: true,
        pickupCity: true,
        dropoffCity: true,
        packageCount: true,
        deliveredAt: true,
        updatedAt: true,
        statusEvents: {
          orderBy: { createdAt: 'asc' },
          select: {
            toStatus: true,
            createdAt: true,
          },
        },
      },
    });

    if (!shipment) {
      throw new AppError({
        statusCode: 404,
        code: 'TRACKING_CODE_NOT_FOUND',
        message: 'No shipment found for that tracking code.',
      });
    }

    sendSuccess(res, shipment);
  }),
);
