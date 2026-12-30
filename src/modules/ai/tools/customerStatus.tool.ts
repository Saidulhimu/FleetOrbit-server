import type { PrismaClient } from '@prisma/client';
import { AppError } from '../../../utils/appError';
import type { AgentEvidence } from '../agent';

export interface CustomerStatusFactsResult {
  trackingCode: string;
  status: string;
  evidence: AgentEvidence[];
  dataVersion: string;
}

/**
 * Strict ownership-scoped read tool for Customer Delivery Status Brief.
 * Sends ZERO exact street addresses, phones, emails, or GPS coordinates to the LLM.
 */
export async function gatherCustomerStatusFacts(
  prisma: PrismaClient,
  params: { shipmentId: string; customerId: string },
): Promise<CustomerStatusFactsResult> {
  const shipment = await prisma.shipment.findFirst({
    where: {
      id: params.shipmentId,
      customerId: params.customerId,
    },
    select: {
      trackingCode: true,
      status: true,
      pickupCity: true,
      dropoffCity: true,
      paymentMethod: true,
      paymentStatus: true,
      deliveredAt: true,
      updatedAt: true,
      statusEvents: {
        orderBy: { createdAt: 'asc' },
        select: { toStatus: true, createdAt: true },
        take: 10,
      },
      pod: {
        select: {
          otpVerifiedAt: true,
          photoObjectKey: true,
          signatureObjectKey: true,
          deliveredAt: true,
        },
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

  const evidence: AgentEvidence[] = [];
  const pushEvidence = (text: string, category: string) => {
    if (evidence.length < 12) {
      evidence.push({ id: `E${evidence.length + 1}`, text, category });
    }
  };

  pushEvidence(
    `Shipment ${shipment.trackingCode} route: ${shipment.pickupCity} to ${shipment.dropoffCity}. Current status: ${shipment.status}.`,
    'STATUS',
  );
  pushEvidence(
    `Payment method: ${shipment.paymentMethod}; recorded payment status: ${shipment.paymentStatus}.`,
    'PAYMENT',
  );

  for (const evt of shipment.statusEvents.slice(-6)) {
    pushEvidence(
      `Recorded milestone ${evt.toStatus} on ${evt.createdAt.toISOString().slice(0, 16).replace('T', ' ')} UTC.`,
      'TIMELINE',
    );
  }

  if (shipment.pod) {
    pushEvidence(
      `Proof of delivery record present: OTP verified=${shipment.pod.otpVerifiedAt ? 'yes' : 'no'}, photo attached=${shipment.pod.photoObjectKey ? 'yes' : 'no'}, signature attached=${shipment.pod.signatureObjectKey ? 'yes' : 'no'}.`,
      'POD',
    );
  } else {
    pushEvidence('No proof-of-delivery record has been recorded yet.', 'POD');
  }

  if (shipment.deliveredAt) {
    pushEvidence(
      `Delivered timestamp recorded: ${shipment.deliveredAt.toISOString().slice(0, 16).replace('T', ' ')} UTC.`,
      'DELIVERY',
    );
  }

  return {
    trackingCode: shipment.trackingCode,
    status: shipment.status,
    evidence,
    dataVersion: `${shipment.status}:${shipment.paymentStatus}:${shipment.statusEvents.length}:${Boolean(shipment.pod)}`,
  };
}
