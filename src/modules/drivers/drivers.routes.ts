import { DutyState, EmploymentStatus, LicenceClass, Role } from '@prisma/client';
import { Router } from 'express';
import { z } from 'zod';
import { getPrismaClient } from '../../config/database';
import { ACTIVE_TRIP_STATUSES, isLicenceCompatible } from '../../core/constants';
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

const createDriverProfileSchema = z.object({
  userId: z.string().min(1),
  licenceNo: z.string().trim().min(4).max(50).transform((v) => v.toUpperCase()),
  licenceClass: z.nativeEnum(LicenceClass),
  licenceExpiry: z.string().datetime(),
  employmentStatus: z.nativeEnum(EmploymentStatus).default(EmploymentStatus.ACTIVE),
  dutyState: z.nativeEnum(DutyState).default(DutyState.ON_DUTY),
  emergencyContact: z.string().trim().max(32).optional(),
});

const updateDriverProfileSchema = z.object({
  licenceNo: z.string().trim().min(4).max(50).transform((v) => v.toUpperCase()).optional(),
  licenceClass: z.nativeEnum(LicenceClass).optional(),
  licenceExpiry: z.string().datetime().optional(),
  employmentStatus: z.nativeEnum(EmploymentStatus).optional(),
  dutyState: z.nativeEnum(DutyState).optional(),
  emergencyContact: z.string().trim().max(32).nullable().optional(),
});

const selfUpdateSchema = z.object({
  dutyState: z.nativeEnum(DutyState).optional(),
  emergencyContact: z.string().trim().max(32).nullable().optional(),
});

const eligibleQuerySchema = z.object({
  requiredLicence: z.nativeEnum(LicenceClass).optional(),
});

export const driversRouter = Router();

driversRouter.get(
  '/',
  requireAuth,
  requireRole(Role.ADMIN, Role.FLEET_MANAGER, Role.DISPATCHER),
  asyncHandler(async (req, res) => {
    const prisma = requireDb();
    const query = paginationQuerySchema.parse(req.query);
    const { skip, take } = toSkipTake(query);

    const where = query.search
      ? {
          OR: [
            { licenceNo: { contains: query.search, mode: 'insensitive' as const } },
            { user: { name: { contains: query.search, mode: 'insensitive' as const } } },
          ],
        }
      : {};

    const [profiles, total] = await Promise.all([
      prisma.driverProfile.findMany({
        where,
        include: {
          user: { select: { id: true, name: true, email: true, phone: true, isActive: true } },
          trips: {
            where: { status: { in: [...ACTIVE_TRIP_STATUSES] } },
            select: { id: true, code: true, status: true },
          },
        },
        orderBy: { createdAt: query.sortOrder },
        skip,
        take,
      }),
      prisma.driverProfile.count({ where }),
    ]);

    const now = new Date();
    const items = profiles.map((profile) => ({
      ...profile,
      activeTrip: profile.trips[0] ?? null,
      licenceExpired: profile.licenceExpiry <= now,
    }));

    sendSuccess(res, items, 200, { page: query.page, limit: query.limit, total });
  }),
);

driversRouter.get(
  '/eligible',
  requireAuth,
  requireRole(Role.ADMIN, Role.DISPATCHER, Role.FLEET_MANAGER),
  asyncHandler(async (req, res) => {
    const prisma = requireDb();
    const { requiredLicence } = eligibleQuerySchema.parse(req.query);
    const now = new Date();

    const profiles = await prisma.driverProfile.findMany({
      include: {
        user: { select: { id: true, name: true, email: true, isActive: true } },
        trips: {
          where: { status: { in: [...ACTIVE_TRIP_STATUSES] } },
          select: { id: true, code: true, status: true },
        },
      },
      orderBy: { createdAt: 'asc' },
    });

    const candidates = profiles.map((driver) => {
      const blockReasons: Array<{ code: string; message: string }> = [];
      const activeTrip = driver.trips[0] ?? null;

      if (!driver.user.isActive || driver.employmentStatus !== EmploymentStatus.ACTIVE) {
        blockReasons.push({ code: 'DRIVER_INACTIVE', message: 'Driver employment status is not active.' });
      }
      if (driver.dutyState !== DutyState.ON_DUTY) {
        blockReasons.push({ code: 'DRIVER_OFF_DUTY', message: `Driver is currently ${driver.dutyState}.` });
      }
      if (driver.licenceExpiry <= now) {
        blockReasons.push({ code: 'LICENCE_EXPIRED', message: 'Driver licence has expired.' });
      }
      if (requiredLicence && !isLicenceCompatible(driver.licenceClass, requiredLicence)) {
        blockReasons.push({
          code: 'LICENCE_INCOMPATIBLE',
          message: `Requires ${requiredLicence} licence class (driver has ${driver.licenceClass}).`,
        });
      }
      if (activeTrip) {
        blockReasons.push({
          code: 'DRIVER_ALREADY_ACTIVE',
          message: `Driver is already assigned to active trip ${activeTrip.code}.`,
        });
      }

      return {
        driver,
        eligible: blockReasons.length === 0,
        blockReasons,
      };
    });

    sendSuccess(res, candidates);
  }),
);

driversRouter.post(
  '/',
  requireAuth,
  requireRole(Role.ADMIN, Role.FLEET_MANAGER),
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const actor = requireAuthUser(req);
    const input = createDriverProfileSchema.parse(req.body);
    const prisma = requireDb();

    const user = await prisma.user.findUnique({ where: { id: input.userId } });
    if (!user || user.role !== Role.DRIVER) {
      throw new AppError({
        statusCode: 422,
        code: 'INVALID_DRIVER_USER',
        message: 'Target user must exist and hold the DRIVER role.',
      });
    }

    const created = await prisma.$transaction(async (tx) => {
      const profile = await tx.driverProfile.create({
        data: {
          ...input,
          licenceExpiry: new Date(input.licenceExpiry),
        },
        include: { user: { select: { id: true, name: true, email: true, phone: true } } },
      });

      await recordAuditLog(tx, {
        actorId: actor.id,
        action: 'DRIVER_PROFILE_CREATED',
        resourceType: 'DriverProfile',
        resourceId: profile.id,
        requestId: typeof res.locals.requestId === 'string' ? res.locals.requestId : undefined,
      });

      return profile;
    });

    sendSuccess(res, created, 201);
  }),
);

driversRouter.get(
  '/:id',
  requireAuth,
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const actor = requireAuthUser(req);
    const id = String(req.params.id);
    const prisma = requireDb();

    const profile = await prisma.driverProfile.findUnique({
      where: { id },
      include: {
        user: { select: { id: true, name: true, email: true, phone: true, isActive: true } },
        trips: {
          orderBy: { createdAt: 'desc' },
          take: 15,
          select: { id: true, code: true, status: true, plannedStartAt: true, completedAt: true },
        },
      },
    });

    if (!profile) {
      throw new AppError({ statusCode: 404, code: 'DRIVER_NOT_FOUND', message: 'Driver profile not found.' });
    }

    const isStaffViewer =
      actor.role === Role.ADMIN || actor.role === Role.FLEET_MANAGER || actor.role === Role.DISPATCHER;
    if (!isStaffViewer && profile.userId !== actor.id) {
      throw new AppError({ statusCode: 403, code: 'FORBIDDEN', message: 'You can only view your own driver profile.' });
    }

    sendSuccess(res, profile);
  }),
);

driversRouter.patch(
  '/:id',
  requireAuth,
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const actor = requireAuthUser(req);
    const id = String(req.params.id);
    const prisma = requireDb();

    const existing = await prisma.driverProfile.findUnique({ where: { id } });
    if (!existing) {
      throw new AppError({ statusCode: 404, code: 'DRIVER_NOT_FOUND', message: 'Driver profile not found.' });
    }

    const isManager = actor.role === Role.ADMIN || actor.role === Role.FLEET_MANAGER;
    if (!isManager && existing.userId !== actor.id) {
      throw new AppError({ statusCode: 403, code: 'FORBIDDEN', message: 'Not permitted to modify this driver profile.' });
    }

    const data = isManager
      ? (() => {
          const parsed = updateDriverProfileSchema.parse(req.body);
          return {
            ...parsed,
            licenceExpiry: parsed.licenceExpiry ? new Date(parsed.licenceExpiry) : undefined,
          };
        })()
      : selfUpdateSchema.parse(req.body);

    const updated = await prisma.$transaction(async (tx) => {
      const profile = await tx.driverProfile.update({
        where: { id },
        data,
        include: { user: { select: { id: true, name: true, email: true, phone: true } } },
      });

      if (isManager) {
        await recordAuditLog(tx, {
          actorId: actor.id,
          action: 'DRIVER_PROFILE_UPDATED',
          resourceType: 'DriverProfile',
          resourceId: id,
          requestId: typeof res.locals.requestId === 'string' ? res.locals.requestId : undefined,
          metadata: { updatedFields: Object.keys(data) },
        });
      }

      return profile;
    });

    sendSuccess(res, updated);
  }),
);
