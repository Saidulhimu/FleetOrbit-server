import { Role } from '@prisma/client';
import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { z } from 'zod';
import { getPrismaClient } from '../../config/database';
import {
  requireAuth,
  requireAuthUser,
  requireRole,
  type AuthenticatedRequest,
} from '../../middleware/auth';
import { createNotification } from '../../utils/audit';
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

const createTicketSchema = z.object({
  shipmentId: z.string().optional(),
  subject: z.string().trim().min(3).max(160),
  message: z.string().trim().min(10).max(1500),
});

const respondTicketSchema = z.object({
  status: z.enum(['OPEN', 'IN_PROGRESS', 'RESOLVED']),
  response: z.string().trim().min(3).max(1500),
});

export const contactRouter = Router();

const contactLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    error: {
      code: 'RATE_LIMITED',
      message: 'Too many inquiries submitted. Please try again later.',
    },
  },
});

const contactInquirySchema = z.object({
  name: z.string().trim().min(2).max(100),
  company: z.string().trim().max(120).optional(),
  email: z.string().trim().email().max(160),
  phone: z.string().trim().max(30).optional(),
  topic: z.string().trim().min(2).max(80),
  message: z.string().trim().min(10).max(1500),
});

contactRouter.post(
  '/',
  contactLimiter,
  asyncHandler(async (req, res) => {
    const input = contactInquirySchema.parse(req.body);
    const prisma = requireDb();

    const admins = await prisma.user.findMany({
      where: { role: Role.ADMIN, isActive: true },
      select: { id: true },
    });

    const summary = `${input.name}${input.company ? ` (${input.company})` : ''} · ${input.email}${input.phone ? ` · ${input.phone}` : ''}`;

    await prisma.$transaction(async (tx) => {
      for (const admin of admins) {
        await createNotification(tx, {
          userId: admin.id,
          type: 'CONTACT_INQUIRY',
          title: `Website Inquiry: ${input.topic}`,
          body: `${summary} — ${input.message.slice(0, 240)}`,
          resourceType: 'ContactInquiry',
        });
      }
    });

    sendSuccess(
      res,
      {
        received: true,
        message:
          'Thank you for contacting Fleet Orbit. Our Dhaka operations desk has received your inquiry.',
      },
      201,
    );
  }),
);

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

    if (input.shipmentId) {
      const shipment = await prisma.shipment.findFirst({
        where: { id: input.shipmentId, customerId: actor.id },
        select: { id: true },
      });
      if (!shipment) {
        throw new AppError({
          statusCode: 404,
          code: 'SHIPMENT_NOT_FOUND',
          message: 'Referenced shipment was not found in your account.',
        });
      }
    }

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
    const ticketId = String(req.params.id);

    const updated = await prisma.$transaction(async (tx) => {
      const existing = await tx.supportTicket.findUnique({ where: { id: ticketId } });
      if (!existing) {
        throw new AppError({
          statusCode: 404,
          code: 'TICKET_NOT_FOUND',
          message: 'Support ticket not found.',
        });
      }

      const saved = await tx.supportTicket.update({
        where: { id: ticketId },
        data: input,
      });

      await createNotification(tx, {
        userId: existing.customerId,
        type: 'SUPPORT_UPDATE',
        title: `Support Ticket Updated: ${existing.subject}`,
        body: `Status changed to ${input.status}.`,
        resourceType: 'SupportTicket',
        resourceId: saved.id,
      });

      return saved;
    });

    sendSuccess(res, updated);
  }),
);
