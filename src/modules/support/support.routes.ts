import { Role } from '@prisma/client';
import { Router } from 'express';
import { z } from 'zod';
import { getPrismaClient } from '../../config/database';
import { requireAuth, requireAuthUser, requireRole, type AuthenticatedRequest } from '../../middleware/auth';
import { AppError } from '../../utils/appError';
import { asyncHandler } from '../../utils/asyncHandler';
import { sendSuccess } from '../../utils/response';

function requireDb() {
  const prisma = getPrismaClient();
  if (!prisma) {
    throw new AppError({ statusCode: 503, code: 'DATABASE_NOT_CONFIGURED', message: 'Database is not configured yet.' });
  }
  return prisma;
}

const createTicketSchema = z.object({
  shipmentId: z.string().optional(),
  subject: z.string().trim().min(3).max(160),
  message: z.string().trim().min(10).max(1500),
});

const respondTicketSchema = z.object({
  status: z.enum(['OPEN', 'IN_PROGRESS', 'RESOLVED']),
  response: z.string().trim().min(3).max(1500),
});

export const supportRouter = Router();

supportRouter.get(
  '/',
  requireAuth,
  requireRole(Role.ADMIN, Role.DISPATCHER, Role.CUSTOMER),
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const actor = requireAuthUser(req);
    const prisma = requireDb();

    const where = actor.role === Role.CUSTOMER ? { customerId: actor.id } : {};
    const items = await prisma.supportTicket.findMany({
      where,
      include: {
        customer: { select: { id: true, name: true, email: true } },
        shipment: { select: { id: true, trackingCode: true, status: true } },
      },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
    sendSuccess(res, items);
  }),
);

supportRouter.post(
  '/',
  requireAuth,
  requireRole(Role.CUSTOMER),
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const actor = requireAuthUser(req);
    const input = createTicketSchema.parse(req.body);
    const prisma = requireDb();

    const created = await prisma.supportTicket.create({
      data: {
        customerId: actor.id,
        shipmentId: input.shipmentId ?? null,
        subject: input.subject,
        message: input.message,
      },
    });
    sendSuccess(res, created, 201);
  }),
);

supportRouter.patch(
  '/:id',
  requireAuth,
  requireRole(Role.ADMIN, Role.DISPATCHER),
  asyncHandler(async (req, res) => {
    const prisma = requireDb();
    const input = respondTicketSchema.parse(req.body);
    const updated = await prisma.supportTicket.update({
      where: { id: String(req.params.id) },
      data: input,
    });
    sendSuccess(res, updated);
  }),
);
