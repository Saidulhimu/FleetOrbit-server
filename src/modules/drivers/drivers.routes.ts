import { DutyState, EmploymentStatus, LicenceClass, Role } from '@prisma/client';
import { Router } from 'express';
import { z } from 'zod';
import { requireDb } from '../../config/database';
import { ACTIVE_TRIP_STATUSES, isLicenceCompatible } from '../../core/constants';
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

const createDriverProfileSchema = z.object({
  userId: z.string().min(1),
  licenceNo: z
    .string()
    .trim()
    .min(4)
    .max(50)
    .transform((v) => v.toUpperCase()),
  licenceClass: z.nativeEnum(LicenceClass),
  licenceExpiry: z.string().datetime(),
  employmentStatus: z.nativeEnum(EmploymentStatus).default(EmploymentStatus.ACTIVE),
  dutyState: z.nativeEnum(DutyState).default(DutyState.ON_DUTY),
  emergencyContact: z.string().trim().max(32).optional(),
});

const updateDriverProfileSchema = z.object({
  licenceNo: z
    .string()
    .trim()
    .min(4)
    .max(50)
    .transform((v) => v.toUpperCase())
    .optional(),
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

const submitLicenceRenewalSchema = z.object({
  licenceNo: z.string().trim().min(4).max(50),
  licenceClass: z.nativeEnum(LicenceClass),
  licenceExpiry: z.string().min(10),
  proofReference: z.string().trim().min(4).max(300),
  notes: z.string().trim().max(400).optional(),
});

const reviewLicenceRenewalSchema = z.object({
  decision: z.enum(['APPROVE', 'REJECT']),
  reason: z.string().trim().max(400).optional(),
  licenceNo: z.string().trim().min(4).max(50).optional(),
  licenceClass: z.nativeEnum(LicenceClass).optional(),
  licenceExpiry: z.string().min(10).optional(),
});

const directRenewLicenceSchema = z.object({
  licenceNo: z.string().trim().min(4).max(50),
  licenceClass: z.nativeEnum(LicenceClass),
  licenceExpiry: z.string().min(10),
  reason: z.string().trim().min(3).max(400),
});

function parseFutureDate(input: string): Date {
  const parsed = new Date(input.includes('T') ? input : `${input}T23:59:59.000Z`);
  if (Number.isNaN(parsed.getTime())) {
    throw new AppError({
      statusCode: 400,
      code: 'INVALID_EXPIRY_DATE',
      message: 'Please provide a valid licence expiry date.',
    });
  }
  if (parsed <= new Date()) {
    throw new AppError({
      statusCode: 422,
      code: 'EXPIRY_MUST_BE_FUTURE',
      message: 'Renewed licence expiry date must be in the future.',
    });
  }
  return parsed;
}

export const driversRouter = Router();

driversRouter.get(
  '/unlinked-users',
  requireAuth,
  requireRole(Role.ADMIN, Role.FLEET_MANAGER),
  asyncHandler(async (_req, res) => {
    const prisma = requireDb();
    const [unlinkedUsers, existingProfiles] = await Promise.all([
      prisma.user.findMany({
        where: { role: Role.DRIVER, driverProfile: null },
        select: { id: true, name: true, email: true, phone: true, isActive: true },
        orderBy: { createdAt: 'desc' },
      }),
      prisma.driverProfile.findMany({
        select: { licenceNo: true },
      }),
    ]);

    const year = new Date().getFullYear();
    const taken = new Set(existingProfiles.map((p) => p.licenceNo.toUpperCase()));
    let seq = existingProfiles.length + 1;
    let suggestedLicenceNo = `BD-DL-${year}-${String(seq).padStart(4, '0')}`;
    while (taken.has(suggestedLicenceNo)) {
      seq += 1;
      suggestedLicenceNo = `BD-DL-${year}-${String(seq).padStart(4, '0')}`;
    }

    sendSuccess(res, {
      users: unlinkedUsers,
      suggestedLicenceNo,
    });
  }),
);

driversRouter.get(
  '/me',
  requireAuth,
  requireRole(Role.DRIVER),
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const actor = requireAuthUser(req);
    const prisma = requireDb();

    const profile = await prisma.driverProfile.findUnique({
      where: { userId: actor.id },
      include: {
        user: { select: { id: true, name: true, email: true, phone: true, isActive: true } },
        trips: {
          where: { status: { in: [...ACTIVE_TRIP_STATUSES] } },
          select: { id: true, code: true, status: true },
        },
      },
    });

    if (!profile) {
      throw new AppError({
        statusCode: 404,
        code: 'DRIVER_NOT_FOUND',
        message: 'Driver profile not found.',
      });
    }

    const latestEvents = await prisma.auditLog.findMany({
      where: {
        resourceType: 'DriverProfile',
        resourceId: profile.id,
        action: {
          in: [
            'DRIVER_LICENCE_RENEWAL_SUBMITTED',
            'DRIVER_LICENCE_RENEWAL_APPROVED',
            'DRIVER_LICENCE_RENEWAL_REJECTED',
            'DRIVER_LICENCE_RENEWED_BY_STAFF',
          ],
        },
      },
      orderBy: { createdAt: 'desc' },
      take: 1,
    });

    const latest = latestEvents[0] ?? null;
    const pendingRenewal =
      latest && latest.action === 'DRIVER_LICENCE_RENEWAL_SUBMITTED'
        ? {
            id: latest.id,
            submittedAt: latest.createdAt,
            metadata: latest.metadata,
          }
        : null;

    sendSuccess(res, {
      ...profile,
      activeTrip: profile.trips[0] ?? null,
      licenceExpired: profile.licenceExpiry <= new Date(),
      pendingRenewal,
      lastLicenceReview:
        latest && latest.action !== 'DRIVER_LICENCE_RENEWAL_SUBMITTED'
          ? { action: latest.action, reason: latest.reason, at: latest.createdAt }
          : null,
    });
  }),
);

driversRouter.post(
  '/me/licence-renewal',
  requireAuth,
  requireRole(Role.DRIVER),
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const actor = requireAuthUser(req);
    const input = submitLicenceRenewalSchema.parse(req.body);
    const expiryDate = parseFutureDate(input.licenceExpiry);
    const prisma = requireDb();

    const profile = await prisma.driverProfile.findUnique({ where: { userId: actor.id } });
    if (!profile) {
      throw new AppError({
        statusCode: 404,
        code: 'DRIVER_NOT_FOUND',
        message: 'Driver profile not found.',
      });
    }

    await prisma.$transaction(async (tx) => {
      await recordAuditLog(tx, {
        actorId: actor.id,
        action: 'DRIVER_LICENCE_RENEWAL_SUBMITTED',
        resourceType: 'DriverProfile',
        resourceId: profile.id,
        reason: input.notes ?? 'Driver submitted renewed licence proof',
        requestId: typeof res.locals.requestId === 'string' ? res.locals.requestId : undefined,
        metadata: {
          driverName: actor.name,
          previousLicenceNo: profile.licenceNo,
          previousLicenceClass: profile.licenceClass,
          previousLicenceExpiry: profile.licenceExpiry.toISOString(),
          licenceNo: input.licenceNo,
          licenceClass: input.licenceClass,
          licenceExpiry: expiryDate.toISOString(),
          proofReference: input.proofReference,
        },
      });

      const reviewers = await tx.user.findMany({
        where: { role: { in: [Role.ADMIN, Role.FLEET_MANAGER] }, isActive: true },
        select: { id: true },
      });

      for (const reviewer of reviewers) {
        await createNotification(tx, {
          userId: reviewer.id,
          type: 'LICENCE_RENEWAL_SUBMITTED',
          title: `Licence Renewal Proof: ${actor.name}`,
          body: `Submitted ${input.licenceNo} (${input.licenceClass}), exp ${expiryDate.toISOString().slice(0, 10)}. Ref: ${input.proofReference}`,
          resourceType: 'DriverProfile',
          resourceId: profile.id,
        });
      }
    });

    sendSuccess(
      res,
      {
        submitted: true,
        message: 'Licence renewal proof submitted for Fleet Manager / Admin verification.',
      },
      201,
    );
  }),
);

driversRouter.get(
  '/licence-renewals/pending',
  requireAuth,
  requireRole(Role.ADMIN, Role.FLEET_MANAGER),
  asyncHandler(async (_req, res) => {
    const prisma = requireDb();
    const events = await prisma.auditLog.findMany({
      where: {
        resourceType: 'DriverProfile',
        action: {
          in: [
            'DRIVER_LICENCE_RENEWAL_SUBMITTED',
            'DRIVER_LICENCE_RENEWAL_APPROVED',
            'DRIVER_LICENCE_RENEWAL_REJECTED',
            'DRIVER_LICENCE_RENEWED_BY_STAFF',
          ],
        },
      },
      orderBy: { createdAt: 'desc' },
      take: 150,
    });

    const seenDrivers = new Set<string>();
    const pending: Array<{
      id: string;
      driverId: string;
      submittedAt: Date;
      notes: string | null;
      metadata: unknown;
    }> = [];

    for (const event of events) {
      if (seenDrivers.has(event.resourceId)) continue;
      seenDrivers.add(event.resourceId);
      if (event.action === 'DRIVER_LICENCE_RENEWAL_SUBMITTED') {
        pending.push({
          id: event.id,
          driverId: event.resourceId,
          submittedAt: event.createdAt,
          notes: event.reason,
          metadata: event.metadata,
        });
      }
    }

    sendSuccess(res, pending);
  }),
);

driversRouter.post(
  '/:id/licence-review',
  requireAuth,
  requireRole(Role.ADMIN, Role.FLEET_MANAGER),
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const actor = requireAuthUser(req);
    const id = String(req.params.id);
    const input = reviewLicenceRenewalSchema.parse(req.body);
    const prisma = requireDb();

    const result = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT "id" FROM "DriverProfile" WHERE "id" = ${id} FOR UPDATE`;
      const profile = await tx.driverProfile.findUnique({
        where: { id },
        include: { user: { select: { id: true, name: true, email: true } } },
      });
      if (!profile) {
        throw new AppError({
          statusCode: 404,
          code: 'DRIVER_NOT_FOUND',
          message: 'Driver profile not found.',
        });
      }

      const latestSubmission = await tx.auditLog.findFirst({
        where: {
          resourceType: 'DriverProfile',
          resourceId: id,
          action: 'DRIVER_LICENCE_RENEWAL_SUBMITTED',
        },
        orderBy: { createdAt: 'desc' },
      });

      if (input.decision === 'REJECT') {
        const rejectReason = input.reason?.trim() || 'Licence proof could not be verified.';
        await recordAuditLog(tx, {
          actorId: actor.id,
          action: 'DRIVER_LICENCE_RENEWAL_REJECTED',
          resourceType: 'DriverProfile',
          resourceId: id,
          reason: rejectReason,
          requestId: typeof res.locals.requestId === 'string' ? res.locals.requestId : undefined,
        });
        await createNotification(tx, {
          userId: profile.user.id,
          type: 'LICENCE_RENEWAL_REJECTED',
          title: 'Licence Renewal Requires Attention',
          body: rejectReason,
          resourceType: 'DriverProfile',
          resourceId: id,
        });
        return { decision: 'REJECT', driver: profile };
      }

      const meta = (latestSubmission?.metadata ?? {}) as Record<string, unknown>;
      const nextLicenceNo =
        input.licenceNo ?? (typeof meta.licenceNo === 'string' ? meta.licenceNo : undefined);
      const nextLicenceClass =
        input.licenceClass ??
        (meta.licenceClass === 'LIGHT' ||
        meta.licenceClass === 'MEDIUM' ||
        meta.licenceClass === 'HEAVY'
          ? (meta.licenceClass as LicenceClass)
          : undefined);
      const nextLicenceExpiryRaw =
        input.licenceExpiry ??
        (typeof meta.licenceExpiry === 'string' ? meta.licenceExpiry : undefined);

      if (!nextLicenceNo || !nextLicenceClass || !nextLicenceExpiryRaw) {
        throw new AppError({
          statusCode: 422,
          code: 'RENEWAL_DATA_INCOMPLETE',
          message: 'Renewal licence number, class, and future expiry date are required to approve.',
        });
      }

      const nextExpiry = parseFutureDate(nextLicenceExpiryRaw);
      const updated = await tx.driverProfile.update({
        where: { id },
        data: {
          licenceNo: nextLicenceNo,
          licenceClass: nextLicenceClass,
          licenceExpiry: nextExpiry,
          employmentStatus: EmploymentStatus.ACTIVE,
        },
        include: {
          user: { select: { id: true, name: true, email: true, phone: true, isActive: true } },
        },
      });

      await recordAuditLog(tx, {
        actorId: actor.id,
        action: 'DRIVER_LICENCE_RENEWAL_APPROVED',
        resourceType: 'DriverProfile',
        resourceId: id,
        reason: input.reason ?? 'Verified licence renewal proof approved',
        requestId: typeof res.locals.requestId === 'string' ? res.locals.requestId : undefined,
        metadata: {
          licenceNo: nextLicenceNo,
          licenceClass: nextLicenceClass,
          licenceExpiry: nextExpiry.toISOString(),
        },
      });

      await createNotification(tx, {
        userId: profile.user.id,
        type: 'LICENCE_RENEWAL_APPROVED',
        title: 'Licence Renewed & Approved',
        body: `Your licence ${nextLicenceNo} (${nextLicenceClass}) is verified until ${nextExpiry.toISOString().slice(0, 10)}. You are cleared for trips.`,
        resourceType: 'DriverProfile',
        resourceId: id,
      });

      return { decision: 'APPROVE', driver: updated };
    });

    sendSuccess(res, result);
  }),
);

driversRouter.post(
  '/:id/renew-licence',
  requireAuth,
  requireRole(Role.ADMIN, Role.FLEET_MANAGER),
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const actor = requireAuthUser(req);
    const id = String(req.params.id);
    const input = directRenewLicenceSchema.parse(req.body);
    const nextExpiry = parseFutureDate(input.licenceExpiry);
    const prisma = requireDb();

    const updated = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT "id" FROM "DriverProfile" WHERE "id" = ${id} FOR UPDATE`;
      const existing = await tx.driverProfile.findUnique({
        where: { id },
        include: { user: { select: { id: true, name: true } } },
      });
      if (!existing) {
        throw new AppError({
          statusCode: 404,
          code: 'DRIVER_NOT_FOUND',
          message: 'Driver profile not found.',
        });
      }

      const profile = await tx.driverProfile.update({
        where: { id },
        data: {
          licenceNo: input.licenceNo,
          licenceClass: input.licenceClass,
          licenceExpiry: nextExpiry,
          employmentStatus: EmploymentStatus.ACTIVE,
        },
        include: {
          user: { select: { id: true, name: true, email: true, phone: true, isActive: true } },
        },
      });

      await recordAuditLog(tx, {
        actorId: actor.id,
        action: 'DRIVER_LICENCE_RENEWED_BY_STAFF',
        resourceType: 'DriverProfile',
        resourceId: id,
        reason: input.reason,
        requestId: typeof res.locals.requestId === 'string' ? res.locals.requestId : undefined,
        metadata: {
          previousLicenceNo: existing.licenceNo,
          previousLicenceExpiry: existing.licenceExpiry.toISOString(),
          licenceNo: input.licenceNo,
          licenceClass: input.licenceClass,
          licenceExpiry: nextExpiry.toISOString(),
        },
      });

      await createNotification(tx, {
        userId: existing.user.id,
        type: 'LICENCE_RENEWAL_APPROVED',
        title: 'Licence Verified & Updated',
        body: `Your licence ${input.licenceNo} (${input.licenceClass}) is now valid until ${nextExpiry.toISOString().slice(0, 10)}. You are cleared for trips.`,
        resourceType: 'DriverProfile',
        resourceId: id,
      });

      return profile;
    });

    sendSuccess(res, updated);
  }),
);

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
        blockReasons.push({
          code: 'DRIVER_INACTIVE',
          message: 'Driver employment status is not active.',
        });
      }
      if (driver.dutyState !== DutyState.ON_DUTY) {
        blockReasons.push({
          code: 'DRIVER_OFF_DUTY',
          message: `Driver is currently ${driver.dutyState}.`,
        });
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
      throw new AppError({
        statusCode: 404,
        code: 'DRIVER_NOT_FOUND',
        message: 'Driver profile not found.',
      });
    }

    const isStaffViewer =
      actor.role === Role.ADMIN ||
      actor.role === Role.FLEET_MANAGER ||
      actor.role === Role.DISPATCHER;
    if (!isStaffViewer && profile.userId !== actor.id) {
      throw new AppError({
        statusCode: 403,
        code: 'FORBIDDEN',
        message: 'You can only view your own driver profile.',
      });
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
      throw new AppError({
        statusCode: 404,
        code: 'DRIVER_NOT_FOUND',
        message: 'Driver profile not found.',
      });
    }

    const isManager = actor.role === Role.ADMIN || actor.role === Role.FLEET_MANAGER;
    if (!isManager && existing.userId !== actor.id) {
      throw new AppError({
        statusCode: 403,
        code: 'FORBIDDEN',
        message: 'Not permitted to modify this driver profile.',
      });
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
      if (isManager) {
        await tx.$executeRaw`SELECT "id" FROM "DriverProfile" WHERE "id" = ${id} FOR UPDATE`;
        const activeTrip = await tx.trip.findFirst({
          where: { driverId: id, status: { in: [...ACTIVE_TRIP_STATUSES] } },
          include: { vehicle: { select: { requiredLicence: true } } },
        });
        if (activeTrip) {
          const nextEmployment = (data as { employmentStatus?: EmploymentStatus }).employmentStatus;
          const nextDuty = (data as { dutyState?: DutyState }).dutyState;
          const nextLicence = (data as { licenceClass?: LicenceClass }).licenceClass;
          const nextExpiry = (data as { licenceExpiry?: Date }).licenceExpiry;

          if (nextEmployment && nextEmployment !== EmploymentStatus.ACTIVE) {
            throw new AppError({
              statusCode: 409,
              code: 'DRIVER_ON_ACTIVE_TRIP',
              message: `Cannot set employment status to ${nextEmployment} while driver is on active trip ${activeTrip.code}.`,
            });
          }
          if (nextDuty && nextDuty !== DutyState.ON_DUTY) {
            throw new AppError({
              statusCode: 409,
              code: 'DRIVER_ON_ACTIVE_TRIP',
              message: `Cannot set duty state to ${nextDuty} while driver is on active trip ${activeTrip.code}.`,
            });
          }
          if (nextExpiry && nextExpiry <= new Date()) {
            throw new AppError({
              statusCode: 409,
              code: 'LICENCE_EXPIRY_CONFLICTS_ACTIVE_TRIP',
              message: `Cannot set expired licence date while driver is on active trip ${activeTrip.code}.`,
            });
          }
          if (
            nextLicence &&
            activeTrip.vehicle &&
            !isLicenceCompatible(nextLicence, activeTrip.vehicle.requiredLicence)
          ) {
            throw new AppError({
              statusCode: 409,
              code: 'LICENCE_CLASS_CONFLICTS_ACTIVE_TRIP',
              message: `Licence class ${nextLicence} is incompatible with active trip ${activeTrip.code}.`,
            });
          }
        }
      }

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
