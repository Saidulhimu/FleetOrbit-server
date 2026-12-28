import { Role, ShipmentStatus, TrackingSource, TripStatus } from '@prisma/client';
import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { z } from 'zod';
import { getPrismaClient } from '../../config/database';
import { env } from '../../config/env';
import {
  requireAuth,
  requireAuthUser,
  requireRole,
  type AuthenticatedRequest,
} from '../../middleware/auth';
import { emitFleetLocation } from '../../sockets/socketServer';
import { AppError } from '../../utils/appError';
import { asyncHandler } from '../../utils/asyncHandler';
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

const locationSchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  accuracyM: z.number().min(0).max(50_000).optional(),
  speedMps: z.number().min(0).max(100).optional(),
  heading: z.number().min(0).max(360).optional(),
  source: z.nativeEnum(TrackingSource).default(TrackingSource.GPS),
  recordedAt: z.string().datetime().optional(),
});

const gpsRateLimiter = rateLimit({
  windowMs: 10 * 1000,
  max: 15,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: { code: 'RATE_LIMITED', message: 'Location updates are too frequent.' } },
});

function isStale(recordedAt: Date): boolean {
  return Date.now() - recordedAt.getTime() > env.GPS_STALE_THRESHOLD_SECONDS * 1000;
}

export const trackingRouter = Router();

/**
 * BR-19: Explicitly stores GPS vs SIMULATED source. Rejects simulator points
 * when GPS_SIMULATOR_ENABLED is false.
 */
trackingRouter.post(
  '/trips/:id/location',
  requireAuth,
  requireRole(Role.DRIVER, Role.ADMIN, Role.DISPATCHER),
  gpsRateLimiter,
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const actor = requireAuthUser(req);
    const tripId = String(req.params.id);
    const input = locationSchema.parse(req.body);

    if (input.source === TrackingSource.SIMULATED && !env.GPS_SIMULATOR_ENABLED) {
      throw new AppError({
        statusCode: 403,
        code: 'SIMULATOR_DISABLED',
        message: 'GPS simulator is disabled in this environment.',
      });
    }

    const prisma = requireDb();
    const trip = await prisma.trip.findUnique({ where: { id: tripId } });
    if (!trip) {
      throw new AppError({ statusCode: 404, code: 'TRIP_NOT_FOUND', message: 'Trip not found.' });
    }
    if (actor.role === Role.DRIVER && trip.driverId !== actor.driverProfileId) {
      throw new AppError({
        statusCode: 403,
        code: 'FORBIDDEN',
        message: 'Not assigned to this trip.',
      });
    }
    if (!trip.driverId) {
      throw new AppError({
        statusCode: 422,
        code: 'NO_DRIVER_ASSIGNED',
        message: 'Trip has no assigned driver.',
      });
    }
    if (trip.status !== TripStatus.IN_PROGRESS && trip.status !== TripStatus.PAUSED) {
      throw new AppError({
        statusCode: 409,
        code: 'TRIP_NOT_ACTIVE',
        message: 'Location updates are only allowed for in-progress or paused trips.',
      });
    }

    const event = await prisma.trackingEvent.create({
      data: {
        tripId,
        driverId: trip.driverId,
        lat: input.lat,
        lng: input.lng,
        accuracyM: input.accuracyM ?? null,
        speedMps: input.speedMps ?? null,
        heading: input.heading ?? null,
        source: input.source,
        recordedAt: input.recordedAt ? new Date(input.recordedAt) : new Date(),
      },
    });

    emitFleetLocation({
      tripId,
      tripCode: trip.code,
      lat: event.lat,
      lng: event.lng,
      source: event.source,
      recordedAt: event.recordedAt.toISOString(),
    });

    sendSuccess(res, { ...event, stale: false }, 201);
  }),
);

trackingRouter.get(
  '/trips/:id/location-history',
  requireAuth,
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const actor = requireAuthUser(req);
    const tripId = String(req.params.id);
    const prisma = requireDb();

    const trip = await prisma.trip.findUnique({ where: { id: tripId } });
    if (!trip) {
      throw new AppError({ statusCode: 404, code: 'TRIP_NOT_FOUND', message: 'Trip not found.' });
    }

    if (actor.role === Role.CUSTOMER) {
      throw new AppError({
        statusCode: 403,
        code: 'FORBIDDEN',
        message: 'Customers cannot view full trip histories.',
      });
    }
    if (actor.role === Role.DRIVER && trip.driverId !== actor.driverProfileId) {
      throw new AppError({
        statusCode: 403,
        code: 'FORBIDDEN',
        message: 'Not assigned to this trip.',
      });
    }

    const events = await prisma.trackingEvent.findMany({
      where: { tripId },
      orderBy: { recordedAt: 'desc' },
      take: 200,
    });

    sendSuccess(res, events);
  }),
);

trackingRouter.get(
  '/tracking/fleet/live',
  requireAuth,
  requireRole(Role.ADMIN, Role.DISPATCHER, Role.FLEET_MANAGER),
  asyncHandler(async (_req, res) => {
    const prisma = requireDb();
    const activeTrips = await prisma.trip.findMany({
      where: { status: { in: [TripStatus.IN_PROGRESS, TripStatus.PAUSED] } },
      include: {
        vehicle: { select: { id: true, regNo: true, name: true, type: true } },
        driver: { select: { id: true, user: { select: { name: true } } } },
        trackingEvents: { orderBy: { recordedAt: 'desc' }, take: 1 },
        _count: { select: { shipments: { where: { releasedAt: null } } } },
      },
    });

    const items = activeTrips.map((trip) => {
      const latest = trip.trackingEvents[0] ?? null;
      return {
        tripId: trip.id,
        tripCode: trip.code,
        tripStatus: trip.status,
        vehicle: trip.vehicle,
        driverName: trip.driver?.user.name ?? null,
        shipmentCount: trip._count.shipments,
        latestLocation: latest
          ? {
              lat: latest.lat,
              lng: latest.lng,
              source: latest.source,
              accuracyM: latest.accuracyM,
              recordedAt: latest.recordedAt,
              stale: isStale(latest.recordedAt),
            }
          : null,
        staleThresholdSeconds: env.GPS_STALE_THRESHOLD_SECONDS,
      };
    });

    sendSuccess(res, items);
  }),
);

/**
 * Privacy-safe customer tracking view: exposes live vehicle coordinates ONLY
 * when the owning customer's shipment has reached OUT_FOR_DELIVERY.
 */
trackingRouter.get(
  '/tracking/shipments/:shipmentId',
  requireAuth,
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const actor = requireAuthUser(req);
    const shipmentId = String(req.params.shipmentId);
    const prisma = requireDb();

    const shipment = await prisma.shipment.findUnique({
      where: { id: shipmentId },
      include: {
        statusEvents: {
          orderBy: { createdAt: 'asc' },
          select: { toStatus: true, reason: true, createdAt: true },
        },
        tripLinks: {
          where: { releasedAt: null },
          include: {
            trip: {
              include: {
                trackingEvents: { orderBy: { recordedAt: 'desc' }, take: 1 },
              },
            },
          },
        },
      },
    });

    if (!shipment) {
      throw new AppError({
        statusCode: 404,
        code: 'SHIPMENT_NOT_FOUND',
        message: 'Shipment not found.',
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
      const assigned = shipment.tripLinks.some(
        (link) => link.trip.driverId === actor.driverProfileId,
      );
      if (!assigned) {
        throw new AppError({
          statusCode: 403,
          code: 'FORBIDDEN',
          message: 'Not assigned to this shipment.',
        });
      }
    }

    const activeLink = shipment.tripLinks[0] ?? null;
    const latest = activeLink?.trip.trackingEvents[0] ?? null;
    const isStaff =
      actor.role === Role.ADMIN ||
      actor.role === Role.DISPATCHER ||
      actor.role === Role.FLEET_MANAGER;
    const revealPreciseLocation = isStaff || shipment.status === ShipmentStatus.OUT_FOR_DELIVERY;

    sendSuccess(res, {
      shipmentId: shipment.id,
      trackingCode: shipment.trackingCode,
      status: shipment.status,
      pickupCity: shipment.pickupCity,
      dropoffCity: shipment.dropoffCity,
      timeline: shipment.statusEvents,
      locationVisible: revealPreciseLocation && latest !== null,
      latestLocation:
        revealPreciseLocation && latest
          ? {
              lat: latest.lat,
              lng: latest.lng,
              source: latest.source,
              recordedAt: latest.recordedAt,
              stale: isStale(latest.recordedAt),
            }
          : null,
      staleThresholdSeconds: env.GPS_STALE_THRESHOLD_SECONDS,
    });
  }),
);
