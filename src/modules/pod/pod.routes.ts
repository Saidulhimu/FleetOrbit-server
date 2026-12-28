import { Role, ShipmentStatus } from '@prisma/client';
import { Router } from 'express';
import { z } from 'zod';
import { getPrismaClient } from '../../config/database';
import { env } from '../../config/env';
import { generateSixDigitOtp, safeEqualHex, sha256Hex } from '../../core/crypto';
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

const verifyPodSchema = z.object({
  otp: z.string().regex(/^\d{6}$/, 'OTP must be exactly 6 digits.'),
  receiverName: z.string().trim().min(2).max(100),
  photoObjectKey: z.string().trim().min(1).max(300).optional(),
  signatureObjectKey: z.string().trim().min(1).max(300).optional(),
});

const overridePodSchema = z.object({
  receiverName: z.string().trim().min(2).max(100),
  reason: z.string().trim().min(10).max(500),
});

export const podRouter = Router();

/**
 * BR-11: Issues a cryptographically random 6-digit OTP stored strictly as a SHA-256 hash.
 * Resending invalidates prior OTPs and resets attempt counter.
 */
podRouter.post(
  '/shipments/:id/pod/issue-otp',
  requireAuth,
  requireRole(Role.ADMIN, Role.DISPATCHER, Role.DRIVER),
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const actor = requireAuthUser(req);
    const shipmentId = String(req.params.id);
    const prisma = requireDb();

    const shipment = await prisma.shipment.findUnique({
      where: { id: shipmentId },
      include: { tripLinks: { where: { releasedAt: null }, include: { trip: true } } },
    });

    if (!shipment) {
      throw new AppError({
        statusCode: 404,
        code: 'SHIPMENT_NOT_FOUND',
        message: 'Shipment not found.',
      });
    }
    const activeLink = shipment.tripLinks[0];
    if (!activeLink) {
      throw new AppError({
        statusCode: 422,
        code: 'NO_ACTIVE_TRIP',
        message: 'Shipment is not on an active trip.',
      });
    }
    if (actor.role === Role.DRIVER && activeLink.trip.driverId !== actor.driverProfileId) {
      throw new AppError({
        statusCode: 403,
        code: 'FORBIDDEN',
        message: 'Not assigned to this shipment.',
      });
    }
    if (
      shipment.status !== ShipmentStatus.OUT_FOR_DELIVERY &&
      shipment.status !== ShipmentStatus.IN_TRANSIT &&
      shipment.status !== ShipmentStatus.PICKED_UP
    ) {
      throw new AppError({
        statusCode: 409,
        code: 'INVALID_SHIPMENT_STATE_FOR_OTP',
        message: 'OTP can only be issued during pickup/last-mile delivery stages.',
      });
    }

    const plainOtp = generateSixDigitOtp();
    const otpExpiresAt = new Date(Date.now() + env.POD_OTP_TTL_MINUTES * 60 * 1000);

    await prisma.proofOfDelivery.upsert({
      where: { shipmentId },
      update: {
        otpHash: sha256Hex(plainOtp),
        otpExpiresAt,
        otpAttempts: 0,
        otpLockedAt: null,
        otpVerifiedAt: null,
      },
      create: {
        shipmentId,
        tripId: activeLink.tripId,
        driverId: activeLink.trip.driverId,
        otpHash: sha256Hex(plainOtp),
        otpExpiresAt,
        otpAttempts: 0,
      },
    });

    // In production, deliver plainOtp via SMS/email channel to the receiver.
    sendSuccess(res, {
      shipmentId,
      expiresAt: otpExpiresAt.toISOString(),
      maxAttempts: env.POD_OTP_MAX_ATTEMPTS,
      ...(env.NODE_ENV !== 'production' ? { devOtp: plainOtp } : {}),
    });
  }),
);

/**
 * BR-10 & BR-11: Normal DELIVERED transition requires valid OTP plus at least one photo or signature.
 * Locks OTP after 5 failed attempts until reissued.
 */
podRouter.post(
  '/shipments/:id/pod/verify',
  requireAuth,
  requireRole(Role.DRIVER, Role.ADMIN),
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const actor = requireAuthUser(req);
    const shipmentId = String(req.params.id);
    const input = verifyPodSchema.parse(req.body);

    if (!input.photoObjectKey && !input.signatureObjectKey) {
      throw new AppError({
        statusCode: 422,
        code: 'POD_EVIDENCE_REQUIRED',
        message: 'Provide at least one photo or signature reference for proof of delivery.',
      });
    }

    const prisma = requireDb();
    const pod = await prisma.proofOfDelivery.findUnique({
      where: { shipmentId },
      include: { trip: true, shipment: true },
    });

    if (!pod || !pod.otpHash || !pod.otpExpiresAt) {
      throw new AppError({
        statusCode: 422,
        code: 'OTP_NOT_ISSUED',
        message: 'Issue a delivery OTP first.',
      });
    }
    if (actor.role === Role.DRIVER && pod.trip.driverId !== actor.driverProfileId) {
      throw new AppError({
        statusCode: 403,
        code: 'FORBIDDEN',
        message: 'Not assigned to this delivery.',
      });
    }
    if (pod.otpLockedAt || pod.otpAttempts >= env.POD_OTP_MAX_ATTEMPTS) {
      throw new AppError({
        statusCode: 423,
        code: 'OTP_LOCKED',
        message: 'OTP is locked after maximum failed attempts. Reissue a new OTP.',
      });
    }
    if (pod.otpExpiresAt <= new Date()) {
      throw new AppError({
        statusCode: 422,
        code: 'OTP_EXPIRED',
        message: 'OTP has expired. Reissue a new OTP.',
      });
    }

    const matches = safeEqualHex(sha256Hex(input.otp), pod.otpHash);
    if (!matches) {
      const lockedAfterFail = await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT "id" FROM "ProofOfDelivery" WHERE "id" = ${pod.id} FOR UPDATE`;
        const current = await tx.proofOfDelivery.findUnique({ where: { id: pod.id } });
        if (!current) return { locked: true, remaining: 0 };
        const nextAttempts = current.otpAttempts + 1;
        const shouldLock = nextAttempts >= env.POD_OTP_MAX_ATTEMPTS;
        await tx.proofOfDelivery.update({
          where: { id: pod.id },
          data: {
            otpAttempts: nextAttempts,
            ...(shouldLock ? { otpLockedAt: current.otpLockedAt ?? new Date() } : {}),
          },
        });
        return {
          locked: shouldLock,
          remaining: Math.max(0, env.POD_OTP_MAX_ATTEMPTS - nextAttempts),
        };
      });
      throw new AppError({
        statusCode: 422,
        code: lockedAfterFail.locked ? 'OTP_LOCKED' : 'OTP_INVALID',
        message: lockedAfterFail.locked
          ? 'Too many invalid attempts. OTP has been locked.'
          : 'Invalid OTP code.',
        details: { attemptsRemaining: lockedAfterFail.remaining },
      });
    }

    assertShipmentTransition(pod.shipment.status, ShipmentStatus.DELIVERED);

    const now = new Date();
    const updated = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT "id" FROM "Shipment" WHERE "id" = ${shipmentId} FOR UPDATE`;
      const currentShipment = await tx.shipment.findUnique({ where: { id: shipmentId } });
      if (!currentShipment) {
        throw new AppError({
          statusCode: 404,
          code: 'SHIPMENT_NOT_FOUND',
          message: 'Shipment not found.',
        });
      }
      assertShipmentTransition(currentShipment.status, ShipmentStatus.DELIVERED);

      const savedPod = await tx.proofOfDelivery.update({
        where: { id: pod.id },
        data: {
          receiverName: input.receiverName,
          otpVerifiedAt: now,
          photoObjectKey: input.photoObjectKey ?? null,
          signatureObjectKey: input.signatureObjectKey ?? null,
          deliveredAt: now,
        },
      });

      await tx.shipment.update({
        where: { id: shipmentId },
        data: { status: ShipmentStatus.DELIVERED, deliveredAt: now },
      });

      await tx.shipmentStatusEvent.create({
        data: {
          shipmentId,
          fromStatus: currentShipment.status,
          toStatus: ShipmentStatus.DELIVERED,
          actorId: actor.id,
          reason: `Verified e-POD received by ${input.receiverName}`,
          metadata: {
            hasPhoto: Boolean(input.photoObjectKey),
            hasSignature: Boolean(input.signatureObjectKey),
          },
        },
      });

      return savedPod;
    });

    sendSuccess(res, updated);
  }),
);

/**
 * BR-25: Exceptional Admin-only POD override requires mandatory reason and immutable AuditLog.
 */
podRouter.post(
  '/shipments/:id/pod/override',
  requireAuth,
  requireRole(Role.ADMIN),
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const actor = requireAuthUser(req);
    const shipmentId = String(req.params.id);
    const input = overridePodSchema.parse(req.body);
    const prisma = requireDb();

    const shipment = await prisma.shipment.findUnique({
      where: { id: shipmentId },
      include: { tripLinks: { where: { releasedAt: null } } },
    });
    if (!shipment) {
      throw new AppError({
        statusCode: 404,
        code: 'SHIPMENT_NOT_FOUND',
        message: 'Shipment not found.',
      });
    }
    const tripId = shipment.tripLinks[0]?.tripId;
    if (!tripId) {
      throw new AppError({
        statusCode: 422,
        code: 'NO_ACTIVE_TRIP',
        message: 'Shipment has no active trip record.',
      });
    }

    if (
      shipment.status === ShipmentStatus.DELIVERED ||
      shipment.status === ShipmentStatus.CANCELLED ||
      shipment.status === ShipmentStatus.RETURNED
    ) {
      throw new AppError({
        statusCode: 409,
        code: 'INVALID_SHIPMENT_STATE_FOR_OVERRIDE',
        message: `Cannot override POD for a ${shipment.status} shipment.`,
      });
    }

    const now = new Date();
    const saved = await prisma.$transaction(async (tx) => {
      const pod = await tx.proofOfDelivery.upsert({
        where: { shipmentId },
        update: {
          receiverName: input.receiverName,
          overrideReason: input.reason,
          overrideById: actor.id,
          deliveredAt: now,
        },
        create: {
          shipmentId,
          tripId,
          receiverName: input.receiverName,
          overrideReason: input.reason,
          overrideById: actor.id,
          deliveredAt: now,
        },
      });

      await tx.shipment.update({
        where: { id: shipmentId },
        data: { status: ShipmentStatus.DELIVERED, deliveredAt: now },
      });

      await tx.shipmentStatusEvent.create({
        data: {
          shipmentId,
          fromStatus: shipment.status,
          toStatus: ShipmentStatus.DELIVERED,
          actorId: actor.id,
          reason: `ADMIN POD OVERRIDE: ${input.reason}`,
        },
      });

      await recordAuditLog(tx, {
        actorId: actor.id,
        action: 'POD_OVERRIDE_APPROVED',
        resourceType: 'Shipment',
        resourceId: shipmentId,
        reason: input.reason,
        requestId: typeof res.locals.requestId === 'string' ? res.locals.requestId : undefined,
      });

      return pod;
    });

    sendSuccess(res, saved);
  }),
);

podRouter.get(
  '/shipments/:id/pod',
  requireAuth,
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const actor = requireAuthUser(req);
    const shipmentId = String(req.params.id);
    const prisma = requireDb();

    const shipment = await prisma.shipment.findUnique({
      where: { id: shipmentId },
      include: {
        pod: true,
        tripLinks: {
          where: { releasedAt: null },
          include: { trip: { select: { driverId: true } } },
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

    if (!shipment.pod) {
      sendSuccess(res, null);
      return;
    }

    sendSuccess(res, {
      id: shipment.pod.id,
      shipmentId: shipment.pod.shipmentId,
      receiverName: shipment.pod.receiverName,
      otpVerifiedAt: shipment.pod.otpVerifiedAt,
      deliveredAt: shipment.pod.deliveredAt,
      hasPhoto: Boolean(shipment.pod.photoObjectKey),
      hasSignature: Boolean(shipment.pod.signatureObjectKey),
      photoObjectKey: shipment.pod.photoObjectKey,
      signatureObjectKey: shipment.pod.signatureObjectKey,
      overrideReason: shipment.pod.overrideReason,
    });
  }),
);

export const invoicesRouter = Router();

invoicesRouter.get(
  '/:shipmentId',
  requireAuth,
  requireRole(Role.ADMIN, Role.DISPATCHER, Role.CUSTOMER),
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const actor = requireAuthUser(req);
    const shipmentId = String(req.params.shipmentId);
    const prisma = requireDb();

    const shipment = await prisma.shipment.findUnique({
      where: { id: shipmentId },
      include: {
        customer: { select: { id: true, name: true, email: true, phone: true } },
        payments: { orderBy: { createdAt: 'desc' } },
        pod: {
          select: {
            receiverName: true,
            deliveredAt: true,
            otpVerifiedAt: true,
            overrideReason: true,
          },
        },
      },
    });

    if (!shipment) {
      throw new AppError({
        statusCode: 404,
        code: 'INVOICE_NOT_FOUND',
        message: 'Invoice not found.',
      });
    }
    if (actor.role === Role.CUSTOMER && shipment.customerId !== actor.id) {
      throw new AppError({
        statusCode: 404,
        code: 'INVOICE_NOT_FOUND',
        message: 'Invoice not found.',
      });
    }

    sendSuccess(res, {
      invoiceNumber: `INV-${shipment.trackingCode}`,
      issuedAt: new Date().toISOString(),
      shipmentId: shipment.id,
      trackingCode: shipment.trackingCode,
      status: shipment.status,
      customer: shipment.customer,
      pickupCity: shipment.pickupCity,
      dropoffCity: shipment.dropoffCity,
      weightG: shipment.weightG,
      volumeMl: shipment.volumeMl,
      billableWeightG: shipment.billableWeightG,
      currency: shipment.currency,
      totalPaisa: shipment.pricePaisa,
      pricingSnapshot: shipment.pricingSnapshot,
      paymentMethod: shipment.paymentMethod,
      paymentStatus: shipment.paymentStatus,
      payments: shipment.payments,
      pod: shipment.pod,
    });
  }),
);
