import { PaymentMethod, PaymentStatus, Role, ShipmentStatus } from '@prisma/client';
import { Router } from 'express';
import { z } from 'zod';
import { getPrismaClient } from '../../config/database';
import { env } from '../../config/env';
import { generateMerchantTranId } from '../../core/crypto';
import { assertPaymentTransition } from '../../core/stateMachines';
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

const initPaymentSchema = z.object({
  shipmentId: z.string().min(1),
});

const ipnSchema = z.object({
  tran_id: z.string().min(1),
  val_id: z.string().optional(),
  amount: z.string().optional(),
  currency: z.string().optional(),
  status: z.string().min(1),
  event_key: z.string().optional(),
});

const codActionSchema = z.object({
  notes: z.string().trim().max(300).optional(),
});

const refundSchema = z.object({
  amountPaisa: z.union([z.number().int().positive(), z.string().regex(/^\d+$/)]),
  reason: z.string().trim().min(5).max(400),
});

export const paymentsRouter = Router();

paymentsRouter.get(
  '/',
  requireAuth,
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const actor = requireAuthUser(req);
    const prisma = requireDb();

    if (actor.role !== Role.ADMIN && actor.role !== Role.CUSTOMER) {
      throw new AppError({
        statusCode: 403,
        code: 'FORBIDDEN',
        message: 'Not permitted to view payment transactions.',
      });
    }

    const where = actor.role === Role.CUSTOMER ? { shipment: { customerId: actor.id } } : {};
    const payments = await prisma.payment.findMany({
      where,
      include: {
        shipment: {
          select: {
            id: true,
            trackingCode: true,
            status: true,
            customer: { select: { id: true, name: true, email: true } },
          },
        },
        refunds: { orderBy: { createdAt: 'desc' } },
      },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });

    sendSuccess(res, payments);
  }),
);

paymentsRouter.post(
  '/init',
  requireAuth,
  requireRole(Role.CUSTOMER, Role.ADMIN),
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const actor = requireAuthUser(req);
    const { shipmentId } = initPaymentSchema.parse(req.body);
    const prisma = requireDb();

    const shipment = await prisma.shipment.findUnique({ where: { id: shipmentId } });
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
    if (shipment.paymentMethod !== PaymentMethod.ONLINE) {
      throw new AppError({
        statusCode: 422,
        code: 'PAYMENT_METHOD_MISMATCH',
        message: 'Online payment can only be initiated for ONLINE shipments.',
      });
    }
    if (
      shipment.status === ShipmentStatus.CANCELLED ||
      shipment.status === ShipmentStatus.DELIVERED
    ) {
      throw new AppError({
        statusCode: 409,
        code: 'SHIPMENT_NOT_PAYABLE',
        message: `Cannot initiate payment for a ${shipment.status} shipment.`,
      });
    }
    if (shipment.paymentStatus === PaymentStatus.PAID) {
      throw new AppError({
        statusCode: 409,
        code: 'ALREADY_PAID',
        message: 'Shipment is already paid.',
      });
    }

    const merchantTranId = generateMerchantTranId();
    const payment = await prisma.payment.create({
      data: {
        shipmentId,
        provider: env.SSL_STORE_ID ? 'sslcommerz' : 'sslcommerz_sandbox_unconfigured',
        merchantTranId,
        amountPaisa: shipment.pricePaisa,
        currency: 'BDT',
        method: PaymentMethod.ONLINE,
        status: PaymentStatus.INITIATED,
      },
    });

    await prisma.shipment.update({
      where: { id: shipmentId },
      data: { paymentStatus: PaymentStatus.INITIATED },
    });

    const configured = Boolean(env.SSL_STORE_ID && env.SSL_STORE_PASSWORD);
    const redirectUrl = configured
      ? `${env.SSL_IS_LIVE ? 'https://securepay.sslcommerz.com' : 'https://sandbox.sslcommerz.com'}/gwprocess/v4/api.php`
      : `${env.WEB_ORIGIN}/payment/success?tran_id=${merchantTranId}&mode=sandbox_pending`;

    sendSuccess(
      res,
      {
        paymentId: payment.id,
        merchantTranId,
        amountPaisa: payment.amountPaisa,
        currency: 'BDT',
        gatewayConfigured: configured,
        gatewayUrl: redirectUrl,
        note: configured
          ? 'Redirect customer to SSLCommerz gateway; verify via IPN.'
          : 'SSLCommerz credentials are not configured yet. Configure SSL_STORE_ID and SSL_STORE_PASSWORD for live sandbox redirects.',
      },
      201,
    );
  }),
);

// Browser return endpoints are display-only; they NEVER mark a payment PAID (BR-15).
paymentsRouter.post('/success', (req, res) => {
  sendSuccess(res, {
    received: true,
    authoritative: false,
    message:
      'Payment return received. Confirmation happens only after server-to-server IPN verification.',
    tranId: typeof req.body?.tran_id === 'string' ? req.body.tran_id : null,
  });
});

paymentsRouter.post('/fail', (req, res) => {
  sendSuccess(res, {
    received: true,
    status: 'FAILED',
    tranId: typeof req.body?.tran_id === 'string' ? req.body.tran_id : null,
  });
});

paymentsRouter.post('/cancel', (req, res) => {
  sendSuccess(res, {
    received: true,
    status: 'CANCELLED',
    tranId: typeof req.body?.tran_id === 'string' ? req.body.tran_id : null,
  });
});

async function verifyWithSslCommerz(params: {
  valId: string;
  expectedAmountPaisa: bigint;
  expectedCurrency: string;
  tranId: string;
}): Promise<{ verified: boolean; providerTranId?: string; reason?: string }> {
  const baseUrl = env.SSL_IS_LIVE
    ? 'https://securepay.sslcommerz.com'
    : 'https://sandbox.sslcommerz.com';
  const url = new URL(`${baseUrl}/validator/api/validationserverAPI.php`);
  url.searchParams.set('val_id', params.valId);
  url.searchParams.set('store_id', env.SSL_STORE_ID ?? '');
  url.searchParams.set('store_passwd', env.SSL_STORE_PASSWORD ?? '');
  url.searchParams.set('format', 'json');

  const response = await fetch(url.toString(), {
    method: 'GET',
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    return { verified: false, reason: 'SSLCommerz validation server returned non-OK status.' };
  }

  const data = (await response.json()) as {
    status?: string;
    tran_id?: string;
    amount?: string;
    currency?: string;
    bank_tran_id?: string;
  };

  const validStatus = data.status === 'VALID' || data.status === 'VALIDATED';
  if (!validStatus || data.tran_id !== params.tranId) {
    return { verified: false, reason: 'Gateway validation status or transaction ID mismatch.' };
  }

  const gatewayCurrency = (data.currency ?? '').toUpperCase();
  if (gatewayCurrency && gatewayCurrency !== params.expectedCurrency.toUpperCase()) {
    return { verified: false, reason: 'Gateway currency mismatch.' };
  }

  const gatewayAmountMajor = Number(data.amount ?? NaN);
  const expectedMajor = Number(params.expectedAmountPaisa) / 100;
  if (!Number.isFinite(gatewayAmountMajor) || Math.abs(gatewayAmountMajor - expectedMajor) > 0.01) {
    return { verified: false, reason: 'Gateway amount does not match expected payable total.' };
  }

  return { verified: true, providerTranId: data.bank_tran_id };
}

/**
 * BR-15: Cookie-less idempotent IPN callback. Duplicate delivery returns the
 * existing state without double-applying payment or status events.
 * Always verifies with SSLCommerz validation API when gateway credentials are set.
 */
paymentsRouter.post(
  '/ipn',
  asyncHandler(async (req, res) => {
    const input = ipnSchema.parse(req.body);
    const prisma = requireDb();

    const payment = await prisma.payment.findUnique({
      where: { merchantTranId: input.tran_id },
      include: { shipment: true },
    });

    if (!payment) {
      throw new AppError({
        statusCode: 404,
        code: 'PAYMENT_NOT_FOUND',
        message: 'Merchant transaction not found.',
      });
    }

    const eventKey =
      input.event_key ?? `${input.tran_id}:${input.val_id ?? 'none'}:${input.status}`;
    const duplicate = await prisma.paymentEvent.findUnique({ where: { eventKey } });
    if (duplicate) {
      sendSuccess(res, { idempotent: true, paymentId: payment.id, status: payment.status });
      return;
    }

    const claimedSuccess =
      input.status.toUpperCase() === 'VALID' || input.status.toUpperCase() === 'VALIDATED';
    const hasGatewayCreds = Boolean(env.SSL_STORE_ID && env.SSL_STORE_PASSWORD);

    if (claimedSuccess && !hasGatewayCreds && env.NODE_ENV === 'production') {
      throw new AppError({
        statusCode: 503,
        code: 'PAYMENT_GATEWAY_NOT_CONFIGURED',
        message: 'Cannot verify IPN without configured SSLCommerz credentials in production.',
      });
    }

    let isVerifiedSuccess = false;
    let providerTranId: string | undefined;

    if (claimedSuccess && hasGatewayCreds) {
      if (!input.val_id) {
        throw new AppError({
          statusCode: 400,
          code: 'VALIDATION_ID_REQUIRED',
          message: 'SSLCommerz val_id is required to verify payment.',
        });
      }
      const check = await verifyWithSslCommerz({
        valId: input.val_id,
        expectedAmountPaisa: payment.amountPaisa,
        expectedCurrency: payment.currency,
        tranId: payment.merchantTranId,
      });
      if (!check.verified) {
        throw new AppError({
          statusCode: 422,
          code: 'PAYMENT_VERIFICATION_FAILED',
          message: check.reason ?? 'Could not verify transaction with SSLCommerz.',
        });
      }
      isVerifiedSuccess = true;
      providerTranId = check.providerTranId;
    } else if (claimedSuccess && !hasGatewayCreds) {
      // Development/sandbox only when gateway credentials are absent.
      isVerifiedSuccess = true;
    }

    const targetStatus = isVerifiedSuccess ? PaymentStatus.PAID : PaymentStatus.FAILED;

    const updated = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT "id" FROM "Payment" WHERE "id" = ${payment.id} FOR UPDATE`;
      const lockedPayment = await tx.payment.findUnique({
        where: { id: payment.id },
        include: { shipment: true },
      });
      if (!lockedPayment) {
        throw new AppError({
          statusCode: 404,
          code: 'PAYMENT_NOT_FOUND',
          message: 'Merchant transaction not found.',
        });
      }

      const existingEvent = await tx.paymentEvent.findUnique({ where: { eventKey } });
      if (existingEvent) {
        return { payment: lockedPayment, idempotent: true };
      }

      await tx.paymentEvent.create({
        data: {
          paymentId: lockedPayment.id,
          eventKey,
          eventType: 'IPN',
          status: input.status,
          rawMetadata: {
            val_id: input.val_id ?? null,
            currency: input.currency ?? 'BDT',
            verifiedWithGateway: hasGatewayCreds,
          },
        },
      });

      if (lockedPayment.status === PaymentStatus.PAID) {
        return { payment: lockedPayment, idempotent: true };
      }

      const savedPayment = await tx.payment.update({
        where: { id: lockedPayment.id },
        data: {
          status: targetStatus,
          validationId: input.val_id ?? null,
          ...(providerTranId ? { providerTranId } : {}),
          ...(isVerifiedSuccess ? { paidAt: new Date() } : {}),
        },
      });

      await tx.shipment.update({
        where: { id: lockedPayment.shipmentId },
        data: {
          paymentStatus: targetStatus,
          ...(isVerifiedSuccess && lockedPayment.shipment.status === ShipmentStatus.PENDING_PAYMENT
            ? { status: ShipmentStatus.CONFIRMED }
            : {}),
        },
      });

      if (isVerifiedSuccess && lockedPayment.shipment.status === ShipmentStatus.PENDING_PAYMENT) {
        await tx.shipmentStatusEvent.create({
          data: {
            shipmentId: lockedPayment.shipmentId,
            fromStatus: ShipmentStatus.PENDING_PAYMENT,
            toStatus: ShipmentStatus.CONFIRMED,
            actorId: lockedPayment.shipment.customerId,
            reason: `Payment verified (${lockedPayment.merchantTranId})`,
            metadata: { source: 'PAYMENT_IPN_SYSTEM', verifiedWithGateway: hasGatewayCreds },
          },
        });
      }

      return { payment: savedPayment, idempotent: false };
    });

    sendSuccess(res, {
      idempotent: updated.idempotent,
      paymentId: updated.payment.id,
      status: updated.payment.status,
    });
  }),
);

paymentsRouter.post(
  '/:id/cod-collect',
  requireAuth,
  requireRole(Role.DRIVER, Role.ADMIN),
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const actor = requireAuthUser(req);
    const id = String(req.params.id);
    const input = codActionSchema.parse(req.body);
    const prisma = requireDb();

    const shipment = await prisma.shipment.findUnique({
      where: { id },
      include: {
        tripLinks: {
          where: { releasedAt: null },
          include: { trip: { select: { driverId: true } } },
        },
      },
    });
    if (!shipment)
      throw new AppError({
        statusCode: 404,
        code: 'SHIPMENT_NOT_FOUND',
        message: 'Shipment not found.',
      });
    if (actor.role === Role.DRIVER) {
      const assigned = shipment.tripLinks.some(
        (link) => link.trip.driverId === actor.driverProfileId,
      );
      if (!assigned) {
        throw new AppError({
          statusCode: 403,
          code: 'FORBIDDEN',
          message: 'Drivers can only collect COD for shipments assigned to their trip.',
        });
      }
    }
    assertPaymentTransition(shipment.paymentStatus, PaymentStatus.COD_COLLECTED);

    const updated = await prisma.$transaction(async (tx) => {
      const saved = await tx.shipment.update({
        where: { id },
        data: { paymentStatus: PaymentStatus.COD_COLLECTED },
      });
      await recordAuditLog(tx, {
        actorId: actor.id,
        action: 'COD_COLLECTED',
        resourceType: 'Shipment',
        resourceId: id,
        reason: input.notes ?? 'Cash collected on delivery',
      });
      return saved;
    });

    sendSuccess(res, updated);
  }),
);

paymentsRouter.post(
  '/:id/cod-settle',
  requireAuth,
  requireRole(Role.ADMIN),
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const actor = requireAuthUser(req);
    const id = String(req.params.id);
    const input = codActionSchema.parse(req.body);
    const prisma = requireDb();

    const shipment = await prisma.shipment.findUnique({ where: { id } });
    if (!shipment)
      throw new AppError({
        statusCode: 404,
        code: 'SHIPMENT_NOT_FOUND',
        message: 'Shipment not found.',
      });
    assertPaymentTransition(shipment.paymentStatus, PaymentStatus.COD_SETTLED);

    const updated = await prisma.$transaction(async (tx) => {
      const saved = await tx.shipment.update({
        where: { id },
        data: { paymentStatus: PaymentStatus.COD_SETTLED },
      });
      await recordAuditLog(tx, {
        actorId: actor.id,
        action: 'COD_SETTLED',
        resourceType: 'Shipment',
        resourceId: id,
        reason: input.notes ?? 'COD settled with finance',
      });
      return saved;
    });

    sendSuccess(res, updated);
  }),
);

paymentsRouter.post(
  '/:id/refund',
  requireAuth,
  requireRole(Role.ADMIN),
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const actor = requireAuthUser(req);
    const paymentId = String(req.params.id);
    const input = refundSchema.parse(req.body);
    const refundAmount = BigInt(input.amountPaisa);
    const prisma = requireDb();

    const result = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT "id" FROM "Payment" WHERE "id" = ${paymentId} FOR UPDATE`;
      const payment = await tx.payment.findUnique({ where: { id: paymentId } });
      if (!payment) {
        throw new AppError({
          statusCode: 404,
          code: 'PAYMENT_NOT_FOUND',
          message: 'Payment not found.',
        });
      }
      if (payment.status !== PaymentStatus.PAID) {
        throw new AppError({
          statusCode: 422,
          code: 'PAYMENT_NOT_REFUNDABLE',
          message: 'Only PAID payments can be refunded.',
        });
      }
      const remaining = payment.amountPaisa - payment.refundedAmountPaisa;
      if (refundAmount > remaining) {
        throw new AppError({
          statusCode: 422,
          code: 'REFUND_EXCEEDS_BALANCE',
          message: 'Refund amount exceeds the remaining refundable balance.',
        });
      }

      const refund = await tx.refund.create({
        data: {
          paymentId,
          processedById: actor.id,
          amountPaisa: refundAmount,
          currency: 'BDT',
          reason: input.reason,
          status: 'REFUNDED',
        },
      });

      const nextRefunded = payment.refundedAmountPaisa + refundAmount;
      await tx.payment.update({
        where: { id: paymentId },
        data: {
          refundedAmountPaisa: nextRefunded,
          ...(nextRefunded >= payment.amountPaisa ? { status: PaymentStatus.REFUNDED } : {}),
        },
      });

      await recordAuditLog(tx, {
        actorId: actor.id,
        action: 'PAYMENT_REFUNDED',
        resourceType: 'Payment',
        resourceId: paymentId,
        reason: input.reason,
        metadata: { amountPaisa: refundAmount.toString() },
      });

      return refund;
    });

    sendSuccess(res, result, 201);
  }),
);
