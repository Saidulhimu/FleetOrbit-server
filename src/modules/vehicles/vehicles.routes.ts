import { LicenceClass, Role, VehicleState, VehicleType } from '@prisma/client';
import { Router } from 'express';
import { z } from 'zod';
import { getPrismaClient } from '../../config/database';
import { ACTIVE_TRIP_STATUSES } from '../../core/constants';
import { evaluateLoad } from '../../core/capacity';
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

const createVehicleSchema = z.object({
  regNo: z
    .string()
    .trim()
    .min(3)
    .max(40)
    .transform((v) => v.toUpperCase()),
  name: z.string().trim().min(2).max(100),
  type: z.nativeEnum(VehicleType),
  make: z.string().trim().min(1).max(60),
  model: z.string().trim().min(1).max(60),
  requiredLicence: z.nativeEnum(LicenceClass).default(LicenceClass.LIGHT),
  maxWeightG: z.number().int().positive(),
  maxVolumeMl: z.number().int().positive(),
  odometerKm: z.number().int().min(0).default(0),
  nextServiceOdoKm: z.number().int().positive().nullable().optional(),
  nextServiceDate: z.string().datetime().nullable().optional(),
  registrationExpiry: z.string().datetime().nullable().optional(),
  insuranceExpiry: z.string().datetime().nullable().optional(),
  inspectionExpiry: z.string().datetime().nullable().optional(),
});

const updateVehicleSchema = createVehicleSchema.partial();

const updateVehicleStateSchema = z.object({
  state: z.nativeEnum(VehicleState),
  reason: z.string().trim().min(3).max(300),
});

const listVehiclesQuerySchema = paginationQuerySchema.extend({
  state: z.nativeEnum(VehicleState).optional(),
  type: z.nativeEnum(VehicleType).optional(),
});

const eligibleQuerySchema = z.object({
  weightG: z.coerce.number().int().min(0).default(0),
  volumeMl: z.coerce.number().int().min(0).default(0),
});

export const vehiclesRouter = Router();

vehiclesRouter.get(
  '/',
  requireAuth,
  requireRole(Role.ADMIN, Role.FLEET_MANAGER, Role.DISPATCHER),
  asyncHandler(async (req, res) => {
    const prisma = requireDb();
    const query = listVehiclesQuerySchema.parse(req.query);
    const { skip, take } = toSkipTake(query);

    const where = {
      ...(query.state ? { state: query.state } : {}),
      ...(query.type ? { type: query.type } : {}),
      ...(query.search
        ? {
            OR: [
              { regNo: { contains: query.search, mode: 'insensitive' as const } },
              { name: { contains: query.search, mode: 'insensitive' as const } },
              { make: { contains: query.search, mode: 'insensitive' as const } },
            ],
          }
        : {}),
    };

    const [vehicles, total] = await Promise.all([
      prisma.vehicle.findMany({
        where,
        include: {
          trips: {
            where: { status: { in: [...ACTIVE_TRIP_STATUSES] } },
            select: { id: true, code: true, status: true },
          },
          _count: { select: { maintenance: true, trips: true } },
        },
        orderBy: { createdAt: query.sortOrder },
        skip,
        take,
      }),
      prisma.vehicle.count({ where }),
    ]);

    const items = vehicles.map((vehicle) => {
      const now = new Date();
      const activeTrip = vehicle.trips[0] ?? null;
      const maintenanceDue =
        (vehicle.nextServiceOdoKm !== null && vehicle.odometerKm >= vehicle.nextServiceOdoKm) ||
        (vehicle.nextServiceDate !== null && vehicle.nextServiceDate <= now);

      return {
        ...vehicle,
        activeTrip,
        isAvailableForDispatch: vehicle.state === VehicleState.ACTIVE && !activeTrip,
        maintenanceDue,
      };
    });

    sendSuccess(res, items, 200, { page: query.page, limit: query.limit, total });
  }),
);

vehiclesRouter.get(
  '/eligible',
  requireAuth,
  requireRole(Role.ADMIN, Role.DISPATCHER, Role.FLEET_MANAGER),
  asyncHandler(async (req, res) => {
    const prisma = requireDb();
    const { weightG, volumeMl } = eligibleQuerySchema.parse(req.query);

    const vehicles = await prisma.vehicle.findMany({
      include: {
        trips: {
          where: { status: { in: [...ACTIVE_TRIP_STATUSES] } },
          select: { id: true, code: true, status: true },
        },
      },
      orderBy: [{ state: 'asc' }, { maxWeightG: 'asc' }],
    });

    const candidates = vehicles.map((vehicle) => {
      const blockReasons: Array<{ code: string; message: string }> = [];
      const activeTrip = vehicle.trips[0] ?? null;

      if (vehicle.state === VehicleState.IN_MAINTENANCE) {
        blockReasons.push({
          code: 'VEHICLE_IN_MAINTENANCE',
          message: 'Vehicle is currently locked in maintenance.',
        });
      } else if (vehicle.state === VehicleState.RETIRED) {
        blockReasons.push({ code: 'VEHICLE_RETIRED', message: 'Vehicle is retired from service.' });
      }

      if (activeTrip) {
        blockReasons.push({
          code: 'VEHICLE_ALREADY_ACTIVE',
          message: `Vehicle is already assigned to active trip ${activeTrip.code}.`,
        });
      }

      const load = evaluateLoad([{ weightG, volumeMl }], vehicle);
      if (!load.fitsWeight) {
        blockReasons.push({
          code: 'CAPACITY_WEIGHT_EXCEEDED',
          message: `Exceeds payload capacity by ${load.overflowWeightG} g.`,
        });
      }
      if (!load.fitsVolume) {
        blockReasons.push({
          code: 'CAPACITY_VOLUME_EXCEEDED',
          message: `Exceeds cargo volume by ${load.overflowVolumeMl} ml.`,
        });
      }

      return {
        vehicle,
        load,
        eligible: blockReasons.length === 0,
        blockReasons,
      };
    });

    sendSuccess(res, candidates);
  }),
);

vehiclesRouter.post(
  '/',
  requireAuth,
  requireRole(Role.ADMIN, Role.FLEET_MANAGER),
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const actor = requireAuthUser(req);
    const input = createVehicleSchema.parse(req.body);
    const prisma = requireDb();

    const existing = await prisma.vehicle.findUnique({ where: { regNo: input.regNo } });
    if (existing) {
      throw new AppError({
        statusCode: 409,
        code: 'VEHICLE_REG_EXISTS',
        message: 'A vehicle with this registration number already exists.',
      });
    }

    const created = await prisma.$transaction(async (tx) => {
      const vehicle = await tx.vehicle.create({
        data: {
          ...input,
          nextServiceDate: input.nextServiceDate ? new Date(input.nextServiceDate) : null,
          registrationExpiry: input.registrationExpiry ? new Date(input.registrationExpiry) : null,
          insuranceExpiry: input.insuranceExpiry ? new Date(input.insuranceExpiry) : null,
          inspectionExpiry: input.inspectionExpiry ? new Date(input.inspectionExpiry) : null,
        },
      });

      await recordAuditLog(tx, {
        actorId: actor.id,
        action: 'VEHICLE_CREATED',
        resourceType: 'Vehicle',
        resourceId: vehicle.id,
        requestId: typeof res.locals.requestId === 'string' ? res.locals.requestId : undefined,
        metadata: {
          regNo: vehicle.regNo,
          maxWeightG: vehicle.maxWeightG,
          maxVolumeMl: vehicle.maxVolumeMl,
        },
      });

      return vehicle;
    });

    sendSuccess(res, created, 201);
  }),
);

vehiclesRouter.get(
  '/:id',
  requireAuth,
  requireRole(Role.ADMIN, Role.FLEET_MANAGER, Role.DISPATCHER),
  asyncHandler(async (req, res) => {
    const prisma = requireDb();
    const id = String(req.params.id);

    const vehicle = await prisma.vehicle.findUnique({
      where: { id },
      include: {
        trips: {
          orderBy: { createdAt: 'desc' },
          take: 10,
          select: { id: true, code: true, status: true, plannedStartAt: true, completedAt: true },
        },
        maintenance: {
          orderBy: { createdAt: 'desc' },
          take: 10,
        },
      },
    });

    if (!vehicle) {
      throw new AppError({
        statusCode: 404,
        code: 'VEHICLE_NOT_FOUND',
        message: 'Vehicle not found.',
      });
    }

    sendSuccess(res, vehicle);
  }),
);

vehiclesRouter.patch(
  '/:id',
  requireAuth,
  requireRole(Role.ADMIN, Role.FLEET_MANAGER),
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const actor = requireAuthUser(req);
    const id = String(req.params.id);
    const input = updateVehicleSchema.parse(req.body);
    const prisma = requireDb();

    const updated = await prisma.$transaction(async (tx) => {
      const existing = await tx.vehicle.findUnique({ where: { id } });
      if (!existing) {
        throw new AppError({
          statusCode: 404,
          code: 'VEHICLE_NOT_FOUND',
          message: 'Vehicle not found.',
        });
      }

      if (input.odometerKm !== undefined && input.odometerKm < existing.odometerKm) {
        throw new AppError({
          statusCode: 422,
          code: 'ODOMETER_DECREASE_NOT_ALLOWED',
          message: 'Vehicle odometer cannot move backwards.',
        });
      }

      // BR-22: Capacity changes must not invalidate active trip loads.
      if (input.maxWeightG !== undefined || input.maxVolumeMl !== undefined) {
        const nextMaxWeightG = input.maxWeightG ?? existing.maxWeightG;
        const nextMaxVolumeMl = input.maxVolumeMl ?? existing.maxVolumeMl;

        const activeTrips = await tx.trip.findMany({
          where: { vehicleId: id, status: { in: [...ACTIVE_TRIP_STATUSES] } },
          include: {
            shipments: {
              where: { releasedAt: null },
              include: { shipment: { select: { weightG: true, volumeMl: true } } },
            },
          },
        });

        for (const trip of activeTrips) {
          const load = evaluateLoad(
            trip.shipments.map((link) => link.shipment),
            { maxWeightG: nextMaxWeightG, maxVolumeMl: nextMaxVolumeMl },
          );
          if (!load.fits) {
            throw new AppError({
              statusCode: 422,
              code: 'CAPACITY_CHANGE_CONFLICTS_ACTIVE_TRIP',
              message: `New capacity would overload active trip ${trip.code}.`,
              details: {
                tripId: trip.id,
                tripCode: trip.code,
                overflowWeightG: load.overflowWeightG,
                overflowVolumeMl: load.overflowVolumeMl,
              },
            });
          }
        }
      }

      const vehicle = await tx.vehicle.update({
        where: { id },
        data: {
          ...input,
          nextServiceDate:
            input.nextServiceDate === undefined
              ? undefined
              : input.nextServiceDate
                ? new Date(input.nextServiceDate)
                : null,
          registrationExpiry:
            input.registrationExpiry === undefined
              ? undefined
              : input.registrationExpiry
                ? new Date(input.registrationExpiry)
                : null,
          insuranceExpiry:
            input.insuranceExpiry === undefined
              ? undefined
              : input.insuranceExpiry
                ? new Date(input.insuranceExpiry)
                : null,
          inspectionExpiry:
            input.inspectionExpiry === undefined
              ? undefined
              : input.inspectionExpiry
                ? new Date(input.inspectionExpiry)
                : null,
        },
      });

      await recordAuditLog(tx, {
        actorId: actor.id,
        action: 'VEHICLE_UPDATED',
        resourceType: 'Vehicle',
        resourceId: id,
        requestId: typeof res.locals.requestId === 'string' ? res.locals.requestId : undefined,
        metadata: { updatedFields: Object.keys(input) },
      });

      return vehicle;
    });

    sendSuccess(res, updated);
  }),
);

vehiclesRouter.patch(
  '/:id/state',
  requireAuth,
  requireRole(Role.ADMIN, Role.FLEET_MANAGER),
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const actor = requireAuthUser(req);
    const id = String(req.params.id);
    const input = updateVehicleStateSchema.parse(req.body);
    const prisma = requireDb();

    const updated = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT "id" FROM "Vehicle" WHERE "id" = ${id} FOR UPDATE`;
      const existing = await tx.vehicle.findUnique({ where: { id } });
      if (!existing) {
        throw new AppError({
          statusCode: 404,
          code: 'VEHICLE_NOT_FOUND',
          message: 'Vehicle not found.',
        });
      }

      if (input.state !== VehicleState.ACTIVE && existing.state === VehicleState.ACTIVE) {
        const activeTrip = await tx.trip.findFirst({
          where: { vehicleId: id, status: { in: [...ACTIVE_TRIP_STATUSES] } },
          select: { code: true },
        });
        if (activeTrip) {
          throw new AppError({
            statusCode: 409,
            code: 'VEHICLE_ON_ACTIVE_TRIP',
            message: `Cannot mark vehicle ${input.state} while assigned to active trip ${activeTrip.code}.`,
          });
        }
      }

      const vehicle = await tx.vehicle.update({
        where: { id },
        data: { state: input.state },
      });

      await recordAuditLog(tx, {
        actorId: actor.id,
        action: 'VEHICLE_STATE_CHANGED',
        resourceType: 'Vehicle',
        resourceId: id,
        reason: input.reason,
        requestId: typeof res.locals.requestId === 'string' ? res.locals.requestId : undefined,
        metadata: { from: existing.state, to: input.state },
      });

      if (existing.state === VehicleState.IN_MAINTENANCE && input.state === VehicleState.ACTIVE) {
        const dispatchers = await tx.user.findMany({
          where: { role: { in: [Role.DISPATCHER, Role.ADMIN] }, isActive: true },
          select: { id: true },
        });
        for (const recipient of dispatchers) {
          await createNotification(tx, {
            userId: recipient.id,
            type: 'VEHICLE_CLEARED_FOR_ROAD',
            title: `Cleared for Road: ${vehicle.name}`,
            body: `${vehicle.regNo} passed review and is back to ACTIVE status for dispatch (${input.reason}).`,
            resourceType: 'Vehicle',
            resourceId: id,
          });
        }
      }

      return vehicle;
    });

    sendSuccess(res, updated);
  }),
);

vehiclesRouter.get(
  '/:id/maintenance',
  requireAuth,
  requireRole(Role.ADMIN, Role.FLEET_MANAGER, Role.DISPATCHER),
  asyncHandler(async (req, res) => {
    const prisma = requireDb();
    const vehicleId = String(req.params.id);
    const items = await prisma.maintenance.findMany({
      where: { vehicleId },
      orderBy: { createdAt: 'desc' },
    });
    sendSuccess(res, items);
  }),
);
