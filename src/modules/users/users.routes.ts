import { Role } from '@prisma/client';
import { Router } from 'express';
import { z } from 'zod';
import { requireDb } from '../../config/database';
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
import {
  createStaffInvitation,
  resendStaffInvitation,
  revokeStaffInvitation,
} from '../auth/auth.service';
import { createInvitationSchema } from '../auth/auth.validation';

const listUsersQuerySchema = paginationQuerySchema.extend({
  role: z.nativeEnum(Role).optional(),
  isActive: z.enum(['true', 'false']).optional(),
});

const updateUserSchema = z.object({
  name: z.string().trim().min(2).max(100).optional(),
  phone: z.string().trim().min(7).max(24).nullable().optional(),
});

const updateUserStatusSchema = z.object({
  isActive: z.boolean(),
  reason: z.string().trim().min(3).max(300),
});

const auditQuerySchema = paginationQuerySchema.extend({
  resourceType: z.string().trim().max(80).optional(),
  action: z.string().trim().max(80).optional(),
});

const userSelect = {
  id: true,
  name: true,
  email: true,
  phone: true,
  role: true,
  isActive: true,
  mustChangePassword: true,
  createdAt: true,
  updatedAt: true,
  driverProfile: {
    select: { id: true, licenceNo: true, licenceClass: true, licenceExpiry: true, dutyState: true },
  },
} as const;

export const usersRouter = Router();

usersRouter.get(
  '/',
  requireAuth,
  requireRole(Role.ADMIN),
  asyncHandler(async (req, res) => {
    const prisma = requireDb();
    const query = listUsersQuerySchema.parse(req.query);
    const { skip, take } = toSkipTake(query);

    const where = {
      ...(query.role ? { role: query.role } : {}),
      ...(query.isActive !== undefined ? { isActive: query.isActive === 'true' } : {}),
      ...(query.search
        ? {
            OR: [
              { name: { contains: query.search, mode: 'insensitive' as const } },
              { email: { contains: query.search, mode: 'insensitive' as const } },
            ],
          }
        : {}),
    };

    const [items, total] = await Promise.all([
      prisma.user.findMany({
        where,
        select: userSelect,
        orderBy: { createdAt: query.sortOrder },
        skip,
        take,
      }),
      prisma.user.count({ where }),
    ]);

    sendSuccess(res, items, 200, { page: query.page, limit: query.limit, total });
  }),
);

usersRouter.get(
  '/invitations',
  requireAuth,
  requireRole(Role.ADMIN),
  asyncHandler(async (_req, res) => {
    const prisma = requireDb();
    const invitations = await prisma.staffInvitation.findMany({
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        expiresAt: true,
        acceptedAt: true,
        createdAt: true,
        invitedBy: { select: { id: true, name: true, email: true } },
      },
      orderBy: { createdAt: 'desc' },
    });
    sendSuccess(res, invitations);
  }),
);

usersRouter.post(
  '/invitations',
  requireAuth,
  requireRole(Role.ADMIN),
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const actor = requireAuthUser(req);
    const input = createInvitationSchema.parse(req.body);
    const invitation = await createStaffInvitation({
      actorId: actor.id,
      ...input,
      requestId: typeof res.locals.requestId === 'string' ? res.locals.requestId : undefined,
    });
    sendSuccess(res, invitation, 201);
  }),
);

usersRouter.post(
  '/invitations/:id/resend',
  requireAuth,
  requireRole(Role.ADMIN),
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const actor = requireAuthUser(req);
    const result = await resendStaffInvitation({
      actorId: actor.id,
      invitationId: String(req.params.id),
      requestId: typeof res.locals.requestId === 'string' ? res.locals.requestId : undefined,
    });
    sendSuccess(res, result);
  }),
);

usersRouter.delete(
  '/invitations/:id',
  requireAuth,
  requireRole(Role.ADMIN),
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const actor = requireAuthUser(req);
    await revokeStaffInvitation({
      actorId: actor.id,
      invitationId: String(req.params.id),
      requestId: typeof res.locals.requestId === 'string' ? res.locals.requestId : undefined,
    });
    res.status(204).send();
  }),
);

usersRouter.get(
  '/:id',
  requireAuth,
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const actor = requireAuthUser(req);
    const targetId = String(req.params.id);

    if (actor.role !== Role.ADMIN && actor.id !== targetId) {
      throw new AppError({
        statusCode: 403,
        code: 'FORBIDDEN',
        message: 'You can only view your own profile.',
      });
    }

    const prisma = requireDb();
    const user = await prisma.user.findUnique({ where: { id: targetId }, select: userSelect });
    if (!user) {
      throw new AppError({ statusCode: 404, code: 'USER_NOT_FOUND', message: 'User not found.' });
    }

    sendSuccess(res, user);
  }),
);

usersRouter.patch(
  '/:id',
  requireAuth,
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const actor = requireAuthUser(req);
    const targetId = String(req.params.id);

    if (actor.role !== Role.ADMIN && actor.id !== targetId) {
      throw new AppError({
        statusCode: 403,
        code: 'FORBIDDEN',
        message: 'You can only update your own profile.',
      });
    }

    const input = updateUserSchema.parse(req.body);
    const prisma = requireDb();

    const updated = await prisma.user.update({
      where: { id: targetId },
      data: input,
      select: userSelect,
    });

    sendSuccess(res, updated);
  }),
);

usersRouter.patch(
  '/:id/status',
  requireAuth,
  requireRole(Role.ADMIN),
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const actor = requireAuthUser(req);
    const targetId = String(req.params.id);
    const input = updateUserStatusSchema.parse(req.body);

    if (actor.id === targetId && !input.isActive) {
      throw new AppError({
        statusCode: 422,
        code: 'CANNOT_DEACTIVATE_SELF',
        message: 'Admins cannot deactivate their own account.',
      });
    }

    const prisma = requireDb();
    const updated = await prisma.$transaction(async (tx) => {
      const user = await tx.user.update({
        where: { id: targetId },
        data: { isActive: input.isActive },
        select: userSelect,
      });

      if (!input.isActive) {
        await tx.refreshToken.updateMany({
          where: { userId: targetId, revokedAt: null },
          data: { revokedAt: new Date() },
        });
      }

      await recordAuditLog(tx, {
        actorId: actor.id,
        action: input.isActive ? 'USER_ACTIVATED' : 'USER_SUSPENDED',
        resourceType: 'User',
        resourceId: targetId,
        reason: input.reason,
        requestId: typeof res.locals.requestId === 'string' ? res.locals.requestId : undefined,
      });

      return user;
    });

    sendSuccess(res, updated);
  }),
);

export const auditLogsRouter = Router();

auditLogsRouter.get(
  '/',
  requireAuth,
  requireRole(Role.ADMIN),
  asyncHandler(async (req, res) => {
    const prisma = requireDb();
    const query = auditQuerySchema.parse(req.query);
    const { skip, take } = toSkipTake(query);

    const where = {
      ...(query.resourceType ? { resourceType: query.resourceType } : {}),
      ...(query.action ? { action: query.action } : {}),
    };

    const [items, total] = await Promise.all([
      prisma.auditLog.findMany({
        where,
        include: { actor: { select: { id: true, name: true, email: true, role: true } } },
        orderBy: { createdAt: query.sortOrder },
        skip,
        take,
      }),
      prisma.auditLog.count({ where }),
    ]);

    sendSuccess(res, items, 200, { page: query.page, limit: query.limit, total });
  }),
);

export const notificationsRouter = Router();

notificationsRouter.get(
  '/',
  requireAuth,
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const actor = requireAuthUser(req);
    const prisma = requireDb();
    const [items, unreadCount] = await Promise.all([
      prisma.notification.findMany({
        where: { userId: actor.id },
        orderBy: { createdAt: 'desc' },
        take: 50,
      }),
      prisma.notification.count({
        where: { userId: actor.id, readAt: null },
      }),
    ]);
    sendSuccess(res, { items, unreadCount });
  }),
);

notificationsRouter.patch(
  '/:id/read',
  requireAuth,
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const actor = requireAuthUser(req);
    const prisma = requireDb();
    const id = String(req.params.id);

    const updated = await prisma.notification.updateMany({
      where: { id, userId: actor.id, readAt: null },
      data: { readAt: new Date() },
    });

    if (updated.count === 0) {
      throw new AppError({
        statusCode: 404,
        code: 'NOTIFICATION_NOT_FOUND',
        message: 'Notification not found.',
      });
    }

    sendSuccess(res, { id, read: true });
  }),
);

notificationsRouter.post(
  '/read-all',
  requireAuth,
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const actor = requireAuthUser(req);
    const prisma = requireDb();
    await prisma.notification.updateMany({
      where: { userId: actor.id, readAt: null },
      data: { readAt: new Date() },
    });
    sendSuccess(res, { success: true });
  }),
);
