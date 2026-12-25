import { MaintenanceState, MaintenanceType, Role, VehicleState } from '@prisma/client';
import { Router } from 'express';
import { z } from 'zod';
import { getPrismaClient } from '../../config/database';
import { requireAuth, requireAuthUser, requireRole, type AuthenticatedRequest } from '../../middleware/auth';
import { recordAuditLog } from '../../utils/audit';
import { AppError } from '../../utils/appError';
import { asyncHandler } from '../../utils/asyncHandler';
import { paginationQuerySchema, toSkipTake } from '../../utils/pagination';
import { sendSuccess } from '../../utils/response';

function requireDb() {
  const prisma = getPrismaClient();
  if (!prisma) {
    throw new AppError({ statusCode: 503, code: 'DATABASE_NOT_CONFIGURED', message: 'Database is not configured yet.' });
  }
  return prisma;
}

const createMaintenanceSchema = z.object({
  vehicleId: z.string().min(1),
  type: z.nativeEnum(MaintenanceType),
  description: z.string().trim().min(4).max(500),
  dueDate: z.string().datetime().optional(),
  dueOdometerKm: z.number().int().positive().optional(),
  costPaisa: z.union([z.number().int().min(0), z.string().regex(/^\d+$/)]).default(0),
  serviceProvider: z.string().trim().max(120).optional(),
  notes: z.string().trim().max(500).optional(),
  lockVehicleNow: z.boolean().default(false),
});

const updateMaintenanceSchema = z.object({
  description: z.string().trim().min(4).max(500).optional(),
  dueDate: z.string().datetime().nullable().optional(),
  dueOdometerKm: z.number().int().positive().nullable().optional(),
  costPaisa: z.union([z.number().int().min(0), z.string().regex(/^\d+$/)]).optional(),
  serviceProvider: z.string().trim().max(120).nullable().optional(),
  notes: z.string().trim().max(500).nullable().optional(),
});

const releaseSchema = z.object({
  releaseNotes: z.string().trim().min(3).max(400),
  nextServiceOdoKm: z.number().int().positive().optional(),
  nextServiceDate: z.string().datetime().optional(),
});

const listMaintenanceQuerySchema = paginationQuerySchema.extend({
  state: z.nativeEnum(MaintenanceState).optional(),
  vehicleId: z.string().optional(),
});

export const maintenanceRouter = Router();

maintenanceRouter.get(
  '/',
  requireAuth,
  requireRole(Role.ADMIN, Role.FLEET_MANAGER, Role.DISPATCHER),
  asyncHandler(async (req, res) => {
    const prisma = requireDb();
    const query = listMaintenanceQuerySchema.parse(req.query);
    const { skip, take } = toSkipTake(query);

    const where = {
      ...(query.state ? { state: query.state } : {}),
      ...(query.vehicleId ? { vehicleId: query.vehicleId } : {}),
    };

    const [items, total] = await Promise.all([
      prisma.maintenance.findMany({
        where,
        include: {
          vehicle: { select: { id: true, regNo: true, name: true, state: true, odometerKm: true } },
          reportedBy: { select: { id: true, name: true } },
          releasedBy: { select: { id: true, name: true } },
        },
        orderBy: { createdAt: query.sortOrder },
        skip,
        take,
      }),
      prisma.maintenance.count({ where }),
    ]);

    sendSuccess(res, items, 200, { page: query.page, limit: query.limit, total });
  }),
);

maintenanceRouter.post(
  '/',
  requireAuth,
  requireRole(Role.ADMIN, Role.FLEET_MANAGER),
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const actor = requireAuthUser(req);
    const input = createMaintenanceSchema.parse(req.body);
    const prisma = requireDb();

    const created = await prisma.$transaction(async (tx) => {
      const vehicle = await tx.vehicle.findUnique({ where: { id: input.vehicleId } });
      if (!vehicle) {
        throw new AppError({ statusCode: 404, code: 'VEHICLE_NOT_FOUND', message: 'Vehicle not found.' });
      }

      const record = await tx.maintenance.create({
        data: {
          vehicleId: input.vehicleId,
          reportedById: actor.id,
          type: input.type,
          description: input.description,
          state: input.lockVehicleNow ? MaintenanceState.IN_PROGRESS : MaintenanceState.SCHEDULED,
          startedAt: input.lockVehicleNow ? new Date() : null,
          dueDate: input.dueDate ? new Date(input.dueDate) : null,
          dueOdometerKm: input.dueOdometerKm ?? null,
          costPaisa: BigInt(input.costPaisa),
          serviceProvider: input.serviceProvider ?? null,
          notes: input.notes ?? null,
        },
      });

      if (input.lockVehicleNow) {
        await tx.vehicle.update({
          where: { id: input.vehicleId },
          data: { state: VehicleState.IN_MAINTENANCE },
        });
      }

      await recordAuditLog(tx, {
        actorId: actor.id,
        action: 'MAINTENANCE_CREATED',
        resourceType: 'Maintenance',
        resourceId: record.id,
        requestId: typeof res.locals.requestId === 'string' ? res.locals.requestId : undefined,
        metadata: { vehicleId: input.vehicleId, lockedVehicle: input.lockVehicleNow },
      });

      return record;
    });

    sendSuccess(res, created, 201);
  }),
);

maintenanceRouter.get(
  '/:id',
  requireAuth,
  requireRole(Role.ADMIN, Role.FLEET_MANAGER, Role.DISPATCHER),
  asyncHandler(async (req, res) => {
    const prisma = requireDb();
    const record = await prisma.maintenance.findUnique({
      where: { id: String(req.params.id) },
      include: {
        vehicle: true,
        reportedBy: { select: { id: true, name: true, email: true } },
        releasedBy: { select: { id: true, name: true, email: true } },
      },
    });
    if (!record) {
      throw new AppError({ statusCode: 404, code: 'MAINTENANCE_NOT_FOUND', message: 'Maintenance record not found.' });
    }
    sendSuccess(res, record);
  }),
);

maintenanceRouter.patch(
  '/:id',
  requireAuth,
  requireRole(Role.ADMIN, Role.FLEET_MANAGER),
  asyncHandler(async (req, res) => {
    const prisma = requireDb();
    const input = updateMaintenanceSchema.parse(req.body);
    const updated = await prisma.maintenance.update({
      where: { id: String(req.params.id) },
      data: {
        ...input,
        costPaisa: input.costPaisa !== undefined ? BigInt(input.costPaisa) : undefined,
        dueDate: input.dueDate === undefined ? undefined : input.dueDate ? new Date(input.dueDate) : null,
      },
    });
    sendSuccess(res, updated);
  }),
);

maintenanceRouter.post(
  '/:id/start',
  requireAuth,
  requireRole(Role.ADMIN, Role.FLEET_MANAGER),
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const actor = requireAuthUser(req);
    const id = String(req.params.id);
    const prisma = requireDb();

    const updated = await prisma.$transaction(async (tx) => {
      const existing = await tx.maintenance.findUnique({ where: { id } });
      if (!existing) {
        throw new AppError({ statusCode: 404, code: 'MAINTENANCE_NOT_FOUND', message: 'Maintenance record not found.' });
      }

      const record = await tx.maintenance.update({
        where: { id },
        data: { state: MaintenanceState.IN_PROGRESS, startedAt: new Date() },
      });

      await tx.vehicle.update({
        where: { id: existing.vehicleId },
        data: { state: VehicleState.IN_MAINTENANCE },
      });

      await recordAuditLog(tx, {
        actorId: actor.id,
        action: 'MAINTENANCE_STARTED',
        resourceType: 'Maintenance',
        resourceId: id,
        metadata: { vehicleId: existing.vehicleId },
      });

      return record;
    });

    sendSuccess(res, updated);
  }),
);

/**
 * FR-MNT-05: Completing maintenance does NOT automatically release the vehicle.
 * An explicit inspection release action is required.
 */
maintenanceRouter.post(
  '/:id/complete',
  requireAuth,
  requireRole(Role.ADMIN, Role.FLEET_MANAGER),
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const actor = requireAuthUser(req);
    const id = String(req.params.id);
    const prisma = requireDb();

    const updated = await prisma.$transaction(async (tx) => {
      const record = await tx.maintenance.update({
        where: { id },
        data: { state: MaintenanceState.COMPLETED, completedAt: new Date() },
      });

      await recordAuditLog(tx, {
        actorId: actor.id,
        action: 'MAINTENANCE_COMPLETED',
        resourceType: 'Maintenance',
        resourceId: id,
        metadata: { vehicleId: record.vehicleId, awaitingInspectionRelease: true },
      });

      return record;
    });

    sendSuccess(res, updated);
  }),
);

maintenanceRouter.post(
  '/:id/release-vehicle',
  requireAuth,
  requireRole(Role.ADMIN, Role.FLEET_MANAGER),
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const actor = requireAuthUser(req);
    const id = String(req.params.id);
    const input = releaseSchema.parse(req.body);
    const prisma = requireDb();

    const updated = await prisma.$transaction(async (tx) => {
      const existing = await tx.maintenance.findUnique({ where: { id } });
      if (!existing) {
        throw new AppError({ statusCode: 404, code: 'MAINTENANCE_NOT_FOUND', message: 'Maintenance record not found.' });
      }
      if (existing.state !== MaintenanceState.COMPLETED) {
        throw new AppError({
          statusCode: 422,
          code: 'MAINTENANCE_NOT_COMPLETED',
          message: 'Complete maintenance before releasing the vehicle.',
        });
      }

      const record = await tx.maintenance.update({
        where: { id },
        data: { releasedById: actor.id, releasedAt: new Date(), releaseNotes: input.releaseNotes },
      });

      await tx.vehicle.update({
        where: { id: existing.vehicleId },
        data: {
          state: VehicleState.ACTIVE,
          ...(input.nextServiceOdoKm ? { nextServiceOdoKm: input.nextServiceOdoKm } : {}),
          ...(input.nextServiceDate ? { nextServiceDate: new Date(input.nextServiceDate) } : {}),
        },
      });

      await recordAuditLog(tx, {
        actorId: actor.id,
        action: 'VEHICLE_RELEASED_FROM_MAINTENANCE',
        resourceType: 'Vehicle',
        resourceId: existing.vehicleId,
        reason: input.releaseNotes,
        metadata: { maintenanceId: id },
      });

      return record;
    });

    sendSuccess(res, updated);
  }),
);
