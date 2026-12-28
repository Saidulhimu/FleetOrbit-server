import {
  AssignmentResponse,
  DutyState,
  EmploymentStatus,
  ExceptionStatus,
  ExceptionType,
  Role,
  ShipmentStatus,
  TripStatus,
  TripStopStatus,
  TripStopType,
  VehicleState,
} from '@prisma/client';
import { Router } from 'express';
import { z } from 'zod';
import { getPrismaClient } from '../../config/database';
import { ACTIVE_TRIP_STATUSES, isLicenceCompatible } from '../../core/constants';
import { assertCapacity, evaluateLoad } from '../../core/capacity';
import { generateTripCode } from '../../core/crypto';
import { assertShipmentTransition, assertTripTransition } from '../../core/stateMachines';
import {
  requireAuth,
  requireAuthUser,
  requireRole,
  type AuthenticatedRequest,
} from '../../middleware/auth';
import { createNotification, recordAuditLog } from '../../utils/audit';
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

const createTripSchema = z.object({
  plannedStartAt: z.string().datetime().optional(),
  plannedEndAt: z.string().datetime().optional(),
  notes: z.string().trim().max(500).optional(),
  shipmentIds: z.array(z.string().min(1)).max(50).default([]),
});

const attachShipmentsSchema = z.object({
  shipmentIds: z.array(z.string().min(1)).min(1).max(50),
});

const reorderStopsSchema = z.object({
  stops: z
    .array(
      z.object({
        id: z.string().min(1),
        sequence: z.number().int().positive(),
      }),
    )
    .min(2),
});

const assignTripSchema = z.object({
  vehicleId: z.string().min(1),
  driverId: z.string().min(1),
});

const declineSchema = z.object({
  reason: z.string().trim().min(3).max(300),
});

const startTripSchema = z.object({
  startOdoKm: z.number().int().min(0),
});

const completeTripSchema = z.object({
  endOdoKm: z.number().int().min(0),
});

const reasonSchema = z.object({
  reason: z.string().trim().min(3).max(300),
});

const updateStopStatusSchema = z.object({
  status: z.nativeEnum(TripStopStatus),
});

const reportExceptionSchema = z.object({
  type: z.nativeEnum(ExceptionType),
  description: z.string().trim().min(5).max(500),
  tripId: z.string().optional(),
  shipmentId: z.string().optional(),
  lat: z.number().min(-90).max(90).optional(),
  lng: z.number().min(-180).max(180).optional(),
});

const resolveExceptionSchema = z.object({
  status: z.enum([ExceptionStatus.ACKNOWLEDGED, ExceptionStatus.RESOLVED]),
  resolution: z.string().trim().min(3).max(400),
});

const listTripsQuerySchema = paginationQuerySchema.extend({
  status: z.nativeEnum(TripStatus).optional(),
});

const tripDetailInclude = {
  dispatcher: { select: { id: true, name: true, email: true } },
  vehicle: true,
  driver: { include: { user: { select: { id: true, name: true, email: true, phone: true } } } },
  shipments: {
    where: { releasedAt: null },
    include: {
      shipment: {
        select: {
          id: true,
          trackingCode: true,
          status: true,
          paymentStatus: true,
          weightG: true,
          volumeMl: true,
          pickupAddress: true,
          pickupCity: true,
          dropoffAddress: true,
          dropoffCity: true,
          receiverName: true,
          receiverPhone: true,
          description: true,
        },
      },
    },
  },
  stops: { orderBy: { sequence: 'asc' as const } },
  assignments: { orderBy: { assignedAt: 'desc' as const }, take: 10 },
  statusEvents: {
    orderBy: { createdAt: 'desc' as const },
    include: { actor: { select: { id: true, name: true, role: true } } },
  },
} as const;

export const tripsRouter = Router();

tripsRouter.get(
  '/',
  requireAuth,
  requireRole(Role.ADMIN, Role.DISPATCHER, Role.FLEET_MANAGER, Role.DRIVER),
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const actor = requireAuthUser(req);
    const prisma = requireDb();
    const query = listTripsQuerySchema.parse(req.query);
    const { skip, take } = toSkipTake(query);

    const where = {
      ...(actor.role === Role.DRIVER ? { driverId: actor.driverProfileId ?? '__none__' } : {}),
      ...(query.status ? { status: query.status } : {}),
      ...(query.search ? { code: { contains: query.search, mode: 'insensitive' as const } } : {}),
    };

    const [trips, total] = await Promise.all([
      prisma.trip.findMany({
        where,
        include: {
          vehicle: {
            select: {
              id: true,
              regNo: true,
              name: true,
              maxWeightG: true,
              maxVolumeMl: true,
              state: true,
            },
          },
          driver: {
            select: {
              id: true,
              licenceNo: true,
              licenceClass: true,
              user: { select: { id: true, name: true } },
            },
          },
          shipments: {
            where: { releasedAt: null },
            include: {
              shipment: { select: { id: true, weightG: true, volumeMl: true, status: true } },
            },
          },
          _count: { select: { stops: true } },
        },
        orderBy: { createdAt: query.sortOrder },
        skip,
        take,
      }),
      prisma.trip.count({ where }),
    ]);

    const items = trips.map((trip) => ({
      ...trip,
      loadSummary: trip.vehicle
        ? evaluateLoad(
            trip.shipments.map((link) => link.shipment),
            trip.vehicle,
          )
        : null,
    }));

    sendSuccess(res, items, 200, { page: query.page, limit: query.limit, total });
  }),
);

tripsRouter.post(
  '/',
  requireAuth,
  requireRole(Role.ADMIN, Role.DISPATCHER),
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const actor = requireAuthUser(req);
    const input = createTripSchema.parse(req.body);
    const prisma = requireDb();

    const created = await prisma.$transaction(async (tx) => {
      const trip = await tx.trip.create({
        data: {
          code: generateTripCode(),
          dispatcherId: actor.id,
          status: TripStatus.DRAFT,
          plannedStartAt: input.plannedStartAt ? new Date(input.plannedStartAt) : null,
          plannedEndAt: input.plannedEndAt ? new Date(input.plannedEndAt) : null,
          notes: input.notes ?? null,
        },
      });

      await tx.tripStatusEvent.create({
        data: {
          tripId: trip.id,
          fromStatus: null,
          toStatus: TripStatus.DRAFT,
          actorId: actor.id,
          reason: 'Draft trip created',
        },
      });

      if (input.shipmentIds.length > 0) {
        const shipments = await tx.shipment.findMany({
          where: { id: { in: input.shipmentIds } },
          include: { tripLinks: { where: { releasedAt: null } } },
        });

        let seq = 1;
        for (const shipment of shipments) {
          if (shipment.status !== ShipmentStatus.CONFIRMED || shipment.tripLinks.length > 0) {
            throw new AppError({
              statusCode: 409,
              code: 'SHIPMENT_NOT_ELIGIBLE',
              message: `Shipment ${shipment.trackingCode} is not eligible for trip assignment.`,
            });
          }

          await tx.tripShipment.create({
            data: { tripId: trip.id, shipmentId: shipment.id, createdById: actor.id },
          });

          await tx.tripStop.createMany({
            data: [
              {
                tripId: trip.id,
                shipmentId: shipment.id,
                sequence: seq++,
                type: TripStopType.PICKUP,
                address: shipment.pickupAddress,
                city: shipment.pickupCity,
                lat: shipment.pickupLat,
                lng: shipment.pickupLng,
              },
              {
                tripId: trip.id,
                shipmentId: shipment.id,
                sequence: seq++,
                type: TripStopType.DELIVERY,
                address: shipment.dropoffAddress,
                city: shipment.dropoffCity,
                lat: shipment.dropoffLat,
                lng: shipment.dropoffLng,
              },
            ],
          });
        }
      }

      return tx.trip.findUnique({ where: { id: trip.id }, include: tripDetailInclude });
    });

    sendSuccess(res, created, 201);
  }),
);

tripsRouter.get(
  '/:id',
  requireAuth,
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const actor = requireAuthUser(req);
    const prisma = requireDb();
    const id = String(req.params.id);

    const trip = await prisma.trip.findUnique({ where: { id }, include: tripDetailInclude });
    if (!trip) {
      throw new AppError({ statusCode: 404, code: 'TRIP_NOT_FOUND', message: 'Trip not found.' });
    }

    if (actor.role === Role.DRIVER && trip.driverId !== actor.driverProfileId) {
      throw new AppError({
        statusCode: 403,
        code: 'FORBIDDEN',
        message: 'You can only view your assigned trips.',
      });
    }
    if (actor.role === Role.CUSTOMER) {
      throw new AppError({
        statusCode: 403,
        code: 'FORBIDDEN',
        message: 'Customers cannot inspect internal trip manifests.',
      });
    }

    const loadSummary = trip.vehicle
      ? evaluateLoad(
          trip.shipments.map((link) => link.shipment),
          trip.vehicle,
        )
      : null;

    sendSuccess(res, { ...trip, loadSummary });
  }),
);

/**
 * Adds shipments to a Trip inside a transaction with deterministic row locking
 * (FOR UPDATE on Trip and Vehicle when present) and exact weight/volume guardrails.
 */
tripsRouter.post(
  '/:id/shipments',
  requireAuth,
  requireRole(Role.ADMIN, Role.DISPATCHER),
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const actor = requireAuthUser(req);
    const tripId = String(req.params.id);
    const { shipmentIds } = attachShipmentsSchema.parse(req.body);
    const prisma = requireDb();

    const updated = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT "id" FROM "Trip" WHERE "id" = ${tripId} FOR UPDATE`;

      const trip = await tx.trip.findUnique({
        where: { id: tripId },
        include: {
          vehicle: true,
          shipments: {
            where: { releasedAt: null },
            include: { shipment: true },
          },
          stops: { orderBy: { sequence: 'desc' }, take: 1 },
        },
      });

      if (!trip) {
        throw new AppError({ statusCode: 404, code: 'TRIP_NOT_FOUND', message: 'Trip not found.' });
      }
      if (trip.status !== TripStatus.DRAFT && trip.status !== TripStatus.ASSIGNED) {
        throw new AppError({
          statusCode: 409,
          code: 'TRIP_LOCKED_FOR_SHIPMENTS',
          message: 'Shipments can only be added while the trip is DRAFT or ASSIGNED.',
        });
      }

      if (trip.vehicleId) {
        await tx.$executeRaw`SELECT "id" FROM "Vehicle" WHERE "id" = ${trip.vehicleId} FOR UPDATE`;
      }

      const incoming = await tx.shipment.findMany({
        where: { id: { in: shipmentIds } },
        include: { tripLinks: { where: { releasedAt: null } } },
      });

      if (incoming.length !== shipmentIds.length) {
        throw new AppError({
          statusCode: 404,
          code: 'SHIPMENT_NOT_FOUND',
          message: 'One or more shipments were not found.',
        });
      }

      for (const shipment of incoming) {
        if (shipment.tripLinks.length > 0) {
          throw new AppError({
            statusCode: 409,
            code: 'SHIPMENT_ALREADY_ASSIGNED',
            message: `Shipment ${shipment.trackingCode} already has an open trip association.`,
          });
        }
        if (shipment.status !== ShipmentStatus.CONFIRMED) {
          throw new AppError({
            statusCode: 422,
            code: 'SHIPMENT_NOT_CONFIRMED',
            message: `Shipment ${shipment.trackingCode} must be CONFIRMED before dispatch.`,
          });
        }
      }

      // BR-01, BR-02, BR-03: Re-check combined capacity if vehicle is attached.
      if (trip.vehicle) {
        const combined = [...trip.shipments.map((link) => link.shipment), ...incoming];
        assertCapacity(combined, trip.vehicle);
      }

      let nextSeq = (trip.stops[0]?.sequence ?? 0) + 1;
      for (const shipment of incoming) {
        await tx.tripShipment.create({
          data: { tripId, shipmentId: shipment.id, createdById: actor.id },
        });
        await tx.tripStop.createMany({
          data: [
            {
              tripId,
              shipmentId: shipment.id,
              sequence: nextSeq++,
              type: TripStopType.PICKUP,
              address: shipment.pickupAddress,
              city: shipment.pickupCity,
              lat: shipment.pickupLat,
              lng: shipment.pickupLng,
            },
            {
              tripId,
              shipmentId: shipment.id,
              sequence: nextSeq++,
              type: TripStopType.DELIVERY,
              address: shipment.dropoffAddress,
              city: shipment.dropoffCity,
              lat: shipment.dropoffLat,
              lng: shipment.dropoffLng,
            },
          ],
        });

        if (trip.status === TripStatus.ASSIGNED) {
          assertShipmentTransition(shipment.status, ShipmentStatus.ASSIGNED);
          await tx.shipment.update({
            where: { id: shipment.id },
            data: { status: ShipmentStatus.ASSIGNED },
          });
          await tx.shipmentStatusEvent.create({
            data: {
              shipmentId: shipment.id,
              fromStatus: shipment.status,
              toStatus: ShipmentStatus.ASSIGNED,
              actorId: actor.id,
              reason: `Added to assigned trip ${trip.code}`,
            },
          });
        }
      }

      return tx.trip.findUnique({ where: { id: tripId }, include: tripDetailInclude });
    });

    sendSuccess(res, updated);
  }),
);

tripsRouter.delete(
  '/:id/shipments/:shipmentId',
  requireAuth,
  requireRole(Role.ADMIN, Role.DISPATCHER),
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const actor = requireAuthUser(req);
    const tripId = String(req.params.id);
    const shipmentId = String(req.params.shipmentId);
    const prisma = requireDb();

    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT "id" FROM "Trip" WHERE "id" = ${tripId} FOR UPDATE`;
      const link = await tx.tripShipment.findFirst({
        where: { tripId, shipmentId, releasedAt: null },
        include: { shipment: true, trip: true },
      });

      if (!link) {
        throw new AppError({
          statusCode: 404,
          code: 'TRIP_SHIPMENT_NOT_FOUND',
          message: 'Active link not found.',
        });
      }
      if (
        link.shipment.status !== ShipmentStatus.CONFIRMED &&
        link.shipment.status !== ShipmentStatus.ASSIGNED
      ) {
        throw new AppError({
          statusCode: 409,
          code: 'SHIPMENT_ALREADY_PICKED_UP',
          message: 'Cannot remove a shipment after pickup.',
        });
      }

      await tx.tripShipment.update({
        where: { id: link.id },
        data: { releasedAt: new Date(), releasedReason: 'Removed by dispatcher' },
      });
      await tx.tripStop.deleteMany({ where: { tripId, shipmentId } });

      if (link.shipment.status === ShipmentStatus.ASSIGNED) {
        await tx.shipment.update({
          where: { id: shipmentId },
          data: { status: ShipmentStatus.CONFIRMED },
        });
        await tx.shipmentStatusEvent.create({
          data: {
            shipmentId,
            fromStatus: ShipmentStatus.ASSIGNED,
            toStatus: ShipmentStatus.CONFIRMED,
            actorId: actor.id,
            reason: `Released from trip ${link.trip.code}`,
          },
        });
      }
    });

    res.status(204).send();
  }),
);

tripsRouter.post(
  '/:id/stops/reorder',
  requireAuth,
  requireRole(Role.ADMIN, Role.DISPATCHER),
  asyncHandler(async (req, res) => {
    const tripId = String(req.params.id);
    const { stops } = reorderStopsSchema.parse(req.body);
    const prisma = requireDb();

    await prisma.$transaction(async (tx) => {
      const existingStops = await tx.tripStop.findMany({ where: { tripId } });
      if (existingStops.length !== stops.length) {
        throw new AppError({
          statusCode: 422,
          code: 'INVALID_STOP_COUNT',
          message: 'Provide all trip stops.',
        });
      }

      const sequenceMap = new Map(stops.map((s) => [s.id, s.sequence]));
      const uniqueSequences = new Set(stops.map((s) => s.sequence));
      if (uniqueSequences.size !== stops.length) {
        throw new AppError({
          statusCode: 422,
          code: 'DUPLICATE_SEQUENCE',
          message: 'Stop sequences must be unique.',
        });
      }

      // FR-TRP-04: Validate pickup stop sequence precedes delivery stop sequence for every shipment.
      const pickupSeq = new Map<string, number>();
      const deliverySeq = new Map<string, number>();
      for (const stop of existingStops) {
        const seq = sequenceMap.get(stop.id);
        if (!seq) {
          throw new AppError({
            statusCode: 422,
            code: 'MISSING_STOP',
            message: `Missing stop ${stop.id}.`,
          });
        }
        if (stop.type === TripStopType.PICKUP) pickupSeq.set(stop.shipmentId, seq);
        else deliverySeq.set(stop.shipmentId, seq);
      }
      for (const [shipmentId, pSeq] of pickupSeq.entries()) {
        const dSeq = deliverySeq.get(shipmentId);
        if (dSeq !== undefined && pSeq >= dSeq) {
          throw new AppError({
            statusCode: 422,
            code: 'INVALID_STOP_ORDER',
            message: 'Pickup stop must precede delivery stop for every shipment.',
            details: { shipmentId },
          });
        }
      }

      // Shift sequences temporarily to avoid unique constraint collision on (tripId, sequence).
      for (let i = 0; i < existingStops.length; i += 1) {
        const stop = existingStops[i];
        if (!stop) continue;
        await tx.tripStop.update({ where: { id: stop.id }, data: { sequence: 10000 + i } });
      }
      for (const item of stops) {
        await tx.tripStop.update({ where: { id: item.id }, data: { sequence: item.sequence } });
      }
    });

    const refreshed = await prisma.tripStop.findMany({
      where: { tripId },
      orderBy: { sequence: 'asc' },
    });
    sendSuccess(res, refreshed);
  }),
);

/**
 * Atomic Trip Assignment (BR-01..BR-08):
 * Locks Trip and Vehicle deterministically, reloads active records, validates
 * vehicle maintenance/retirement, driver employment/duty/licence, active-trip uniqueness,
 * and weight/volume capacity inside one PostgreSQL transaction.
 */
tripsRouter.post(
  '/:id/assign',
  requireAuth,
  requireRole(Role.ADMIN, Role.DISPATCHER),
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const actor = requireAuthUser(req);
    const tripId = String(req.params.id);
    const { vehicleId, driverId } = assignTripSchema.parse(req.body);
    const prisma = requireDb();

    const updated = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT "id" FROM "Trip" WHERE "id" = ${tripId} FOR UPDATE`;
      await tx.$executeRaw`SELECT "id" FROM "Vehicle" WHERE "id" = ${vehicleId} FOR UPDATE`;
      await tx.$executeRaw`SELECT "id" FROM "DriverProfile" WHERE "id" = ${driverId} FOR UPDATE`;

      const trip = await tx.trip.findUnique({
        where: { id: tripId },
        include: { shipments: { where: { releasedAt: null }, include: { shipment: true } } },
      });

      if (!trip) {
        throw new AppError({ statusCode: 404, code: 'TRIP_NOT_FOUND', message: 'Trip not found.' });
      }
      assertTripTransition(trip.status, TripStatus.ASSIGNED);

      if (trip.shipments.length === 0) {
        throw new AppError({
          statusCode: 422,
          code: 'TRIP_HAS_NO_SHIPMENTS',
          message: 'Attach at least one shipment before assigning resources.',
        });
      }

      const [vehicle, driver] = await Promise.all([
        tx.vehicle.findUnique({
          where: { id: vehicleId },
          include: {
            trips: { where: { status: { in: [...ACTIVE_TRIP_STATUSES] }, id: { not: tripId } } },
          },
        }),
        tx.driverProfile.findUnique({
          where: { id: driverId },
          include: {
            user: { select: { id: true, name: true, isActive: true } },
            trips: { where: { status: { in: [...ACTIVE_TRIP_STATUSES] }, id: { not: tripId } } },
          },
        }),
      ]);

      if (!vehicle)
        throw new AppError({
          statusCode: 404,
          code: 'VEHICLE_NOT_FOUND',
          message: 'Vehicle not found.',
        });
      if (!driver)
        throw new AppError({
          statusCode: 404,
          code: 'DRIVER_NOT_FOUND',
          message: 'Driver not found.',
        });

      if (vehicle.state !== VehicleState.ACTIVE) {
        throw new AppError({
          statusCode: 422,
          code:
            vehicle.state === VehicleState.IN_MAINTENANCE
              ? 'VEHICLE_IN_MAINTENANCE'
              : 'VEHICLE_RETIRED',
          message: `Vehicle is ${vehicle.state} and cannot be assigned.`,
        });
      }
      if (vehicle.trips.length > 0) {
        throw new AppError({
          statusCode: 409,
          code: 'VEHICLE_ALREADY_ACTIVE',
          message: 'Vehicle is already assigned to another active trip.',
        });
      }

      if (!driver.user.isActive || driver.employmentStatus !== EmploymentStatus.ACTIVE) {
        throw new AppError({
          statusCode: 422,
          code: 'DRIVER_INACTIVE',
          message: 'Driver is not active.',
        });
      }
      if (driver.dutyState !== DutyState.ON_DUTY) {
        throw new AppError({
          statusCode: 422,
          code: 'DRIVER_OFF_DUTY',
          message: `Driver is ${driver.dutyState}.`,
        });
      }
      if (driver.licenceExpiry <= new Date()) {
        throw new AppError({
          statusCode: 422,
          code: 'LICENCE_EXPIRED',
          message: 'Driver licence has expired.',
        });
      }
      if (!isLicenceCompatible(driver.licenceClass, vehicle.requiredLicence)) {
        throw new AppError({
          statusCode: 422,
          code: 'LICENCE_INCOMPATIBLE',
          message: `Vehicle requires ${vehicle.requiredLicence} licence class.`,
        });
      }
      if (driver.trips.length > 0) {
        throw new AppError({
          statusCode: 409,
          code: 'DRIVER_ALREADY_ACTIVE',
          message: 'Driver is already assigned to another active trip.',
        });
      }

      assertCapacity(
        trip.shipments.map((link) => link.shipment),
        vehicle,
      );

      await tx.trip.update({
        where: { id: tripId },
        data: { vehicleId, driverId, status: TripStatus.ASSIGNED },
      });

      await tx.tripAssignment.create({
        data: {
          tripId,
          vehicleId,
          driverId,
          assignedById: actor.id,
          response: AssignmentResponse.PENDING,
        },
      });

      await tx.tripStatusEvent.create({
        data: {
          tripId,
          fromStatus: trip.status,
          toStatus: TripStatus.ASSIGNED,
          actorId: actor.id,
          reason: `Assigned vehicle ${vehicle.regNo} and driver ${driver.user.name}`,
        },
      });

      for (const link of trip.shipments) {
        if (link.shipment.status === ShipmentStatus.CONFIRMED) {
          await tx.shipment.update({
            where: { id: link.shipmentId },
            data: { status: ShipmentStatus.ASSIGNED },
          });
          await tx.shipmentStatusEvent.create({
            data: {
              shipmentId: link.shipmentId,
              fromStatus: ShipmentStatus.CONFIRMED,
              toStatus: ShipmentStatus.ASSIGNED,
              actorId: actor.id,
              reason: `Assigned to trip ${trip.code}`,
            },
          });
        }
      }

      await createNotification(tx, {
        userId: driver.user.id,
        type: 'TRIP_ASSIGNED',
        title: `New Trip Assigned: ${trip.code}`,
        body: `Vehicle ${vehicle.name} (${vehicle.regNo}) with ${trip.shipments.length} shipment(s). Please accept or decline.`,
        resourceType: 'Trip',
        resourceId: tripId,
      });

      return tx.trip.findUnique({ where: { id: tripId }, include: tripDetailInclude });
    });

    sendSuccess(res, updated);
  }),
);

tripsRouter.post(
  '/:id/accept',
  requireAuth,
  requireRole(Role.DRIVER),
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const actor = requireAuthUser(req);
    const tripId = String(req.params.id);
    const prisma = requireDb();

    const updated = await prisma.$transaction(async (tx) => {
      const trip = await tx.trip.findUnique({ where: { id: tripId } });
      if (!trip || !actor.driverProfileId || trip.driverId !== actor.driverProfileId) {
        throw new AppError({
          statusCode: 403,
          code: 'FORBIDDEN',
          message: 'Not assigned to this trip.',
        });
      }
      assertTripTransition(trip.status, TripStatus.ACCEPTED);

      await tx.trip.update({ where: { id: tripId }, data: { status: TripStatus.ACCEPTED } });
      await tx.tripAssignment.updateMany({
        where: {
          tripId,
          driverId: actor.driverProfileId,
          response: AssignmentResponse.PENDING,
          releasedAt: null,
        },
        data: { response: AssignmentResponse.ACCEPTED, respondedAt: new Date() },
      });
      await tx.tripStatusEvent.create({
        data: {
          tripId,
          fromStatus: trip.status,
          toStatus: TripStatus.ACCEPTED,
          actorId: actor.id,
          reason: 'Driver accepted assignment',
        },
      });
      await createNotification(tx, {
        userId: trip.dispatcherId,
        type: 'TRIP_ACCEPTED',
        title: `Trip Accepted: ${trip.code}`,
        body: `${actor.name} accepted trip ${trip.code}.`,
        resourceType: 'Trip',
        resourceId: tripId,
      });

      return tx.trip.findUnique({ where: { id: tripId }, include: tripDetailInclude });
    });

    sendSuccess(res, updated);
  }),
);

tripsRouter.post(
  '/:id/decline',
  requireAuth,
  requireRole(Role.DRIVER),
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const actor = requireAuthUser(req);
    const tripId = String(req.params.id);
    const { reason } = declineSchema.parse(req.body);
    const prisma = requireDb();

    const updated = await prisma.$transaction(async (tx) => {
      const trip = await tx.trip.findUnique({
        where: { id: tripId },
        include: { shipments: { where: { releasedAt: null }, include: { shipment: true } } },
      });
      if (!trip || !actor.driverProfileId || trip.driverId !== actor.driverProfileId) {
        throw new AppError({
          statusCode: 403,
          code: 'FORBIDDEN',
          message: 'Not assigned to this trip.',
        });
      }
      assertTripTransition(trip.status, TripStatus.DRAFT);

      await tx.tripAssignment.updateMany({
        where: {
          tripId,
          driverId: actor.driverProfileId,
          response: AssignmentResponse.PENDING,
          releasedAt: null,
        },
        data: {
          response: AssignmentResponse.DECLINED,
          declineReason: reason,
          respondedAt: new Date(),
          releasedAt: new Date(),
          releaseReason: reason,
        },
      });
      await tx.trip.update({
        where: { id: tripId },
        data: { status: TripStatus.DRAFT, driverId: null, vehicleId: null },
      });
      await tx.tripStatusEvent.create({
        data: {
          tripId,
          fromStatus: trip.status,
          toStatus: TripStatus.DRAFT,
          actorId: actor.id,
          reason,
        },
      });

      for (const link of trip.shipments) {
        if (link.shipment.status === ShipmentStatus.ASSIGNED) {
          await tx.shipment.update({
            where: { id: link.shipmentId },
            data: { status: ShipmentStatus.CONFIRMED },
          });
          await tx.shipmentStatusEvent.create({
            data: {
              shipmentId: link.shipmentId,
              fromStatus: ShipmentStatus.ASSIGNED,
              toStatus: ShipmentStatus.CONFIRMED,
              actorId: actor.id,
              reason: `Trip ${trip.code} declined by driver: ${reason}`,
            },
          });
        }
      }

      await createNotification(tx, {
        userId: trip.dispatcherId,
        type: 'TRIP_DECLINED',
        title: `Trip Declined: ${trip.code}`,
        body: `${actor.name} declined: ${reason}`,
        resourceType: 'Trip',
        resourceId: tripId,
      });

      return tx.trip.findUnique({ where: { id: tripId }, include: tripDetailInclude });
    });

    sendSuccess(res, updated);
  }),
);

tripsRouter.post(
  '/:id/start',
  requireAuth,
  requireRole(Role.DRIVER),
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const actor = requireAuthUser(req);
    const tripId = String(req.params.id);
    const { startOdoKm } = startTripSchema.parse(req.body);
    const prisma = requireDb();

    const updated = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT "id" FROM "Trip" WHERE "id" = ${tripId} FOR UPDATE`;
      const trip = await tx.trip.findUnique({
        where: { id: tripId },
        include: { vehicle: true, driver: true },
      });
      if (!trip || trip.driverId !== actor.driverProfileId) {
        throw new AppError({
          statusCode: 403,
          code: 'FORBIDDEN',
          message: 'Not assigned to this trip.',
        });
      }
      assertTripTransition(trip.status, TripStatus.IN_PROGRESS);

      if (trip.vehicle && trip.vehicle.state !== VehicleState.ACTIVE) {
        throw new AppError({
          statusCode: 422,
          code: 'VEHICLE_NOT_ACTIVE',
          message: `Cannot start trip while vehicle is ${trip.vehicle.state}.`,
        });
      }
      if (trip.driver && trip.driver.licenceExpiry <= new Date()) {
        throw new AppError({
          statusCode: 422,
          code: 'LICENCE_EXPIRED',
          message: 'Cannot start trip with an expired driver licence.',
        });
      }

      // BR-21: Odometer cannot move backwards.
      if (trip.vehicle && startOdoKm < trip.vehicle.odometerKm) {
        throw new AppError({
          statusCode: 422,
          code: 'ODOMETER_DECREASE_NOT_ALLOWED',
          message: `Start odometer (${startOdoKm} km) cannot be lower than current vehicle reading (${trip.vehicle.odometerKm} km).`,
        });
      }

      await tx.trip.update({
        where: { id: tripId },
        data: { status: TripStatus.IN_PROGRESS, startedAt: new Date(), startOdoKm },
      });
      if (trip.vehicleId) {
        await tx.vehicle.update({
          where: { id: trip.vehicleId },
          data: { odometerKm: startOdoKm },
        });
      }
      await tx.tripStatusEvent.create({
        data: {
          tripId,
          fromStatus: trip.status,
          toStatus: TripStatus.IN_PROGRESS,
          actorId: actor.id,
          reason: `Trip started at ${startOdoKm} km`,
        },
      });

      return tx.trip.findUnique({ where: { id: tripId }, include: tripDetailInclude });
    });

    sendSuccess(res, updated);
  }),
);

tripsRouter.post(
  '/:id/pause',
  requireAuth,
  requireRole(Role.ADMIN, Role.DISPATCHER, Role.DRIVER),
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const actor = requireAuthUser(req);
    const tripId = String(req.params.id);
    const { reason } = reasonSchema.parse(req.body);
    const prisma = requireDb();

    const updated = await prisma.$transaction(async (tx) => {
      const trip = await tx.trip.findUnique({ where: { id: tripId } });
      if (!trip)
        throw new AppError({ statusCode: 404, code: 'TRIP_NOT_FOUND', message: 'Trip not found.' });
      if (actor.role === Role.DRIVER && trip.driverId !== actor.driverProfileId) {
        throw new AppError({
          statusCode: 403,
          code: 'FORBIDDEN',
          message: 'Not assigned to this trip.',
        });
      }
      assertTripTransition(trip.status, TripStatus.PAUSED);

      await tx.trip.update({ where: { id: tripId }, data: { status: TripStatus.PAUSED } });
      await tx.tripStatusEvent.create({
        data: {
          tripId,
          fromStatus: trip.status,
          toStatus: TripStatus.PAUSED,
          actorId: actor.id,
          reason,
        },
      });
      return tx.trip.findUnique({ where: { id: tripId }, include: tripDetailInclude });
    });

    sendSuccess(res, updated);
  }),
);

tripsRouter.post(
  '/:id/resume',
  requireAuth,
  requireRole(Role.ADMIN, Role.DISPATCHER, Role.DRIVER),
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const actor = requireAuthUser(req);
    const tripId = String(req.params.id);
    const prisma = requireDb();

    const updated = await prisma.$transaction(async (tx) => {
      const trip = await tx.trip.findUnique({ where: { id: tripId } });
      if (!trip)
        throw new AppError({ statusCode: 404, code: 'TRIP_NOT_FOUND', message: 'Trip not found.' });
      if (actor.role === Role.DRIVER && trip.driverId !== actor.driverProfileId) {
        throw new AppError({
          statusCode: 403,
          code: 'FORBIDDEN',
          message: 'Not assigned to this trip.',
        });
      }
      assertTripTransition(trip.status, TripStatus.IN_PROGRESS);

      await tx.trip.update({ where: { id: tripId }, data: { status: TripStatus.IN_PROGRESS } });
      await tx.tripStatusEvent.create({
        data: {
          tripId,
          fromStatus: trip.status,
          toStatus: TripStatus.IN_PROGRESS,
          actorId: actor.id,
          reason: 'Trip resumed',
        },
      });
      return tx.trip.findUnique({ where: { id: tripId }, include: tripDetailInclude });
    });

    sendSuccess(res, updated);
  }),
);

tripsRouter.post(
  '/:id/complete',
  requireAuth,
  requireRole(Role.ADMIN, Role.DISPATCHER, Role.DRIVER),
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const actor = requireAuthUser(req);
    const tripId = String(req.params.id);
    const { endOdoKm } = completeTripSchema.parse(req.body);
    const prisma = requireDb();

    const updated = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT "id" FROM "Trip" WHERE "id" = ${tripId} FOR UPDATE`;
      const trip = await tx.trip.findUnique({
        where: { id: tripId },
        include: {
          vehicle: true,
          shipments: { where: { releasedAt: null }, include: { shipment: true } },
        },
      });
      if (!trip)
        throw new AppError({ statusCode: 404, code: 'TRIP_NOT_FOUND', message: 'Trip not found.' });
      if (actor.role === Role.DRIVER && trip.driverId !== actor.driverProfileId) {
        throw new AppError({
          statusCode: 403,
          code: 'FORBIDDEN',
          message: 'Not assigned to this trip.',
        });
      }
      assertTripTransition(trip.status, TripStatus.COMPLETED);

      // BR-21: End odometer must be >= start odometer and vehicle current reading.
      const minOdoKm = Math.max(trip.startOdoKm ?? 0, trip.vehicle?.odometerKm ?? 0);
      if (endOdoKm < minOdoKm) {
        throw new AppError({
          statusCode: 422,
          code: 'ODOMETER_DECREASE_NOT_ALLOWED',
          message: `End odometer (${endOdoKm} km) must be at least ${minOdoKm} km.`,
        });
      }

      // BR-23: Every shipment must be closed before trip completion.
      const closedStates = new Set<ShipmentStatus>([
        ShipmentStatus.DELIVERED,
        ShipmentStatus.RETURNED,
        ShipmentStatus.CANCELLED,
        ShipmentStatus.FAILED_ATTEMPT,
      ]);
      const openShipments = trip.shipments.filter(
        (link) => !closedStates.has(link.shipment.status),
      );
      if (openShipments.length > 0) {
        throw new AppError({
          statusCode: 422,
          code: 'OPEN_SHIPMENTS_REMAIN',
          message:
            'All shipments on this trip must be delivered, failed, returned, or cancelled before completing the trip.',
          details: { openShipmentCodes: openShipments.map((s) => s.shipment.trackingCode) },
        });
      }

      await tx.trip.update({
        where: { id: tripId },
        data: { status: TripStatus.COMPLETED, completedAt: new Date(), endOdoKm },
      });
      if (trip.vehicleId) {
        await tx.vehicle.update({
          where: { id: trip.vehicleId },
          data: { odometerKm: Math.max(endOdoKm, trip.vehicle?.odometerKm ?? 0) },
        });
      }
      await tx.tripStatusEvent.create({
        data: {
          tripId,
          fromStatus: trip.status,
          toStatus: TripStatus.COMPLETED,
          actorId: actor.id,
          reason: `Trip completed at ${endOdoKm} km`,
        },
      });

      return tx.trip.findUnique({ where: { id: tripId }, include: tripDetailInclude });
    });

    sendSuccess(res, updated);
  }),
);

tripsRouter.post(
  '/:id/cancel',
  requireAuth,
  requireRole(Role.ADMIN, Role.DISPATCHER),
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const actor = requireAuthUser(req);
    const tripId = String(req.params.id);
    const { reason } = reasonSchema.parse(req.body);
    const prisma = requireDb();

    const updated = await prisma.$transaction(async (tx) => {
      const trip = await tx.trip.findUnique({
        where: { id: tripId },
        include: { shipments: { where: { releasedAt: null }, include: { shipment: true } } },
      });
      if (!trip)
        throw new AppError({ statusCode: 404, code: 'TRIP_NOT_FOUND', message: 'Trip not found.' });
      assertTripTransition(trip.status, TripStatus.CANCELLED);

      await tx.trip.update({ where: { id: tripId }, data: { status: TripStatus.CANCELLED } });
      await tx.tripShipment.updateMany({
        where: { tripId, releasedAt: null },
        data: { releasedAt: new Date(), releasedReason: reason },
      });
      for (const link of trip.shipments) {
        if (link.shipment.status === ShipmentStatus.ASSIGNED) {
          await tx.shipment.update({
            where: { id: link.shipmentId },
            data: { status: ShipmentStatus.CONFIRMED },
          });
          await tx.shipmentStatusEvent.create({
            data: {
              shipmentId: link.shipmentId,
              fromStatus: ShipmentStatus.ASSIGNED,
              toStatus: ShipmentStatus.CONFIRMED,
              actorId: actor.id,
              reason: `Trip ${trip.code} cancelled: ${reason}`,
            },
          });
        }
      }
      await tx.tripStatusEvent.create({
        data: {
          tripId,
          fromStatus: trip.status,
          toStatus: TripStatus.CANCELLED,
          actorId: actor.id,
          reason,
        },
      });
      await recordAuditLog(tx, {
        actorId: actor.id,
        action: 'TRIP_CANCELLED',
        resourceType: 'Trip',
        resourceId: tripId,
        reason,
      });

      return tx.trip.findUnique({ where: { id: tripId }, include: tripDetailInclude });
    });

    sendSuccess(res, updated);
  }),
);

tripsRouter.patch(
  '/:id/stops/:stopId',
  requireAuth,
  requireRole(Role.ADMIN, Role.DISPATCHER, Role.DRIVER),
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const actor = requireAuthUser(req);
    const tripId = String(req.params.id);
    const stopId = String(req.params.stopId);
    const { status } = updateStopStatusSchema.parse(req.body);
    const prisma = requireDb();

    const updated = await prisma.$transaction(async (tx) => {
      const stop = await tx.tripStop.findFirst({
        where: { id: stopId, tripId },
        include: { trip: true, shipment: true },
      });
      if (!stop)
        throw new AppError({
          statusCode: 404,
          code: 'STOP_NOT_FOUND',
          message: 'Trip stop not found.',
        });
      if (actor.role === Role.DRIVER && stop.trip.driverId !== actor.driverProfileId) {
        throw new AppError({
          statusCode: 403,
          code: 'FORBIDDEN',
          message: 'Not assigned to this trip.',
        });
      }

      const saved = await tx.tripStop.update({
        where: { id: stopId },
        data: {
          status,
          ...(status === TripStopStatus.ARRIVED ? { arrivedAt: new Date() } : {}),
          ...(status === TripStopStatus.COMPLETED ? { completedAt: new Date() } : {}),
        },
      });

      if (status === TripStopStatus.COMPLETED && stop.type === TripStopType.PICKUP) {
        if (stop.shipment.status === ShipmentStatus.ASSIGNED) {
          await tx.shipment.update({
            where: { id: stop.shipmentId },
            data: { status: ShipmentStatus.PICKED_UP },
          });
          await tx.shipmentStatusEvent.create({
            data: {
              shipmentId: stop.shipmentId,
              fromStatus: ShipmentStatus.ASSIGNED,
              toStatus: ShipmentStatus.PICKED_UP,
              actorId: actor.id,
              reason: `Pickup stop completed on trip ${stop.trip.code}`,
            },
          });
        }
      }

      if (status === TripStopStatus.ARRIVED && stop.type === TripStopType.DELIVERY) {
        if (stop.shipment.status === ShipmentStatus.PICKED_UP) {
          await tx.shipment.update({
            where: { id: stop.shipmentId },
            data: { status: ShipmentStatus.OUT_FOR_DELIVERY },
          });
          await tx.shipmentStatusEvent.create({
            data: {
              shipmentId: stop.shipmentId,
              fromStatus: ShipmentStatus.PICKED_UP,
              toStatus: ShipmentStatus.OUT_FOR_DELIVERY,
              actorId: actor.id,
              reason: 'Arrived at final delivery stop',
            },
          });
        } else if (stop.shipment.status === ShipmentStatus.IN_TRANSIT) {
          await tx.shipment.update({
            where: { id: stop.shipmentId },
            data: { status: ShipmentStatus.OUT_FOR_DELIVERY },
          });
          await tx.shipmentStatusEvent.create({
            data: {
              shipmentId: stop.shipmentId,
              fromStatus: ShipmentStatus.IN_TRANSIT,
              toStatus: ShipmentStatus.OUT_FOR_DELIVERY,
              actorId: actor.id,
              reason: 'Arrived at final delivery stop',
            },
          });
        }
      }

      return saved;
    });

    sendSuccess(res, updated);
  }),
);

export const exceptionsRouter = Router();

exceptionsRouter.get(
  '/',
  requireAuth,
  requireRole(Role.ADMIN, Role.DISPATCHER, Role.FLEET_MANAGER),
  asyncHandler(async (_req, res) => {
    const prisma = requireDb();
    const items = await prisma.operationalException.findMany({
      include: {
        trip: { select: { id: true, code: true, status: true } },
        shipment: { select: { id: true, trackingCode: true, status: true } },
        reportedBy: { select: { id: true, name: true, role: true } },
      },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
    sendSuccess(res, items);
  }),
);

exceptionsRouter.post(
  '/',
  requireAuth,
  requireRole(Role.DRIVER, Role.DISPATCHER, Role.FLEET_MANAGER, Role.ADMIN),
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const actor = requireAuthUser(req);
    const input = reportExceptionSchema.parse(req.body);
    const prisma = requireDb();

    const created = await prisma.$transaction(async (tx) => {
      if (actor.role === Role.DRIVER) {
        if (input.tripId) {
          const ownedTrip = await tx.trip.findFirst({
            where: { id: input.tripId, driverId: actor.driverProfileId ?? '__none__' },
            select: { id: true },
          });
          if (!ownedTrip) {
            throw new AppError({
              statusCode: 403,
              code: 'FORBIDDEN',
              message: 'Drivers can only report issues on their assigned trips.',
            });
          }
        }
        if (input.shipmentId) {
          const ownedShipment = await tx.shipment.findFirst({
            where: {
              id: input.shipmentId,
              tripLinks: {
                some: { releasedAt: null, trip: { driverId: actor.driverProfileId ?? '__none__' } },
              },
            },
            select: { id: true },
          });
          if (!ownedShipment) {
            throw new AppError({
              statusCode: 403,
              code: 'FORBIDDEN',
              message: 'Drivers can only report issues on shipments assigned to their trips.',
            });
          }
        }
      }

      const record = await tx.operationalException.create({
        data: {
          type: input.type,
          description: input.description,
          tripId: input.tripId ?? null,
          shipmentId: input.shipmentId ?? null,
          reportedById: actor.id,
          lat: input.lat ?? null,
          lng: input.lng ?? null,
        },
      });

      if (input.type === ExceptionType.RECEIVER_UNAVAILABLE && input.shipmentId) {
        const shipment = await tx.shipment.findUnique({ where: { id: input.shipmentId } });
        if (shipment && shipment.status === ShipmentStatus.OUT_FOR_DELIVERY) {
          await tx.shipment.update({
            where: { id: shipment.id },
            data: { status: ShipmentStatus.FAILED_ATTEMPT },
          });
          await tx.shipmentStatusEvent.create({
            data: {
              shipmentId: shipment.id,
              fromStatus: ShipmentStatus.OUT_FOR_DELIVERY,
              toStatus: ShipmentStatus.FAILED_ATTEMPT,
              actorId: actor.id,
              reason: input.description,
            },
          });
        }
      }

      const dispatchers = await tx.user.findMany({
        where: { role: { in: [Role.DISPATCHER, Role.ADMIN] }, isActive: true },
        select: { id: true },
      });
      for (const user of dispatchers) {
        await createNotification(tx, {
          userId: user.id,
          type: 'EXCEPTION_REPORTED',
          title: `Operational Issue: ${input.type}`,
          body: input.description,
          resourceType: 'OperationalException',
          resourceId: record.id,
        });
      }

      return record;
    });

    sendSuccess(res, created, 201);
  }),
);

exceptionsRouter.patch(
  '/:id',
  requireAuth,
  requireRole(Role.ADMIN, Role.DISPATCHER, Role.FLEET_MANAGER),
  asyncHandler(async (req, res) => {
    const prisma = requireDb();
    const input = resolveExceptionSchema.parse(req.body);
    const updated = await prisma.operationalException.update({
      where: { id: String(req.params.id) },
      data: {
        status: input.status,
        resolution: input.resolution,
        ...(input.status === ExceptionStatus.RESOLVED ? { resolvedAt: new Date() } : {}),
      },
    });
    sendSuccess(res, updated);
  }),
);
