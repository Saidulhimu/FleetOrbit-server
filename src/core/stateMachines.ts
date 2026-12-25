import { PaymentStatus, ShipmentStatus, TripStatus } from '@prisma/client';
import { AppError } from '../utils/appError';

export const SHIPMENT_TRANSITIONS: Record<ShipmentStatus, readonly ShipmentStatus[]> = {
  PENDING_PAYMENT: [ShipmentStatus.CONFIRMED, ShipmentStatus.CANCELLED],
  CONFIRMED: [ShipmentStatus.ASSIGNED, ShipmentStatus.CANCELLED],
  ASSIGNED: [ShipmentStatus.CONFIRMED, ShipmentStatus.PICKED_UP, ShipmentStatus.CANCELLED],
  PICKED_UP: [ShipmentStatus.IN_TRANSIT, ShipmentStatus.ON_HOLD],
  IN_TRANSIT: [ShipmentStatus.OUT_FOR_DELIVERY, ShipmentStatus.ON_HOLD],
  ON_HOLD: [ShipmentStatus.IN_TRANSIT, ShipmentStatus.RETURNED, ShipmentStatus.CANCELLED],
  OUT_FOR_DELIVERY: [ShipmentStatus.DELIVERED, ShipmentStatus.FAILED_ATTEMPT],
  FAILED_ATTEMPT: [ShipmentStatus.CONFIRMED, ShipmentStatus.RETURNED],
  DELIVERED: [],
  CANCELLED: [],
  RETURNED: [],
};

export const TRIP_TRANSITIONS: Record<TripStatus, readonly TripStatus[]> = {
  DRAFT: [TripStatus.ASSIGNED, TripStatus.CANCELLED],
  ASSIGNED: [TripStatus.ACCEPTED, TripStatus.DRAFT, TripStatus.CANCELLED],
  ACCEPTED: [TripStatus.IN_PROGRESS, TripStatus.DRAFT, TripStatus.CANCELLED],
  IN_PROGRESS: [TripStatus.PAUSED, TripStatus.COMPLETED, TripStatus.FAILED],
  PAUSED: [TripStatus.IN_PROGRESS, TripStatus.FAILED],
  COMPLETED: [],
  FAILED: [],
  CANCELLED: [],
};

export const PAYMENT_TRANSITIONS: Record<PaymentStatus, readonly PaymentStatus[]> = {
  UNPAID: [PaymentStatus.INITIATED, PaymentStatus.COD_DUE],
  INITIATED: [PaymentStatus.PENDING_VERIFICATION, PaymentStatus.PAID, PaymentStatus.FAILED],
  PENDING_VERIFICATION: [PaymentStatus.PAID, PaymentStatus.FAILED],
  PAID: [PaymentStatus.REFUND_PENDING, PaymentStatus.REFUNDED],
  FAILED: [PaymentStatus.INITIATED],
  REFUND_PENDING: [PaymentStatus.REFUNDED, PaymentStatus.REFUND_FAILED],
  REFUNDED: [],
  REFUND_FAILED: [PaymentStatus.REFUND_PENDING],
  COD_DUE: [PaymentStatus.COD_COLLECTED, PaymentStatus.COD_CANCELLED],
  COD_COLLECTED: [PaymentStatus.COD_SETTLED],
  COD_SETTLED: [],
  COD_CANCELLED: [],
};

export function assertShipmentTransition(from: ShipmentStatus, to: ShipmentStatus): void {
  const allowed = SHIPMENT_TRANSITIONS[from];
  if (!allowed.includes(to)) {
    throw new AppError({
      statusCode: 409,
      code: 'INVALID_SHIPMENT_TRANSITION',
      message: `Cannot transition shipment from ${from} to ${to}.`,
      details: { from, to, allowed },
    });
  }
}

export function assertTripTransition(from: TripStatus, to: TripStatus): void {
  const allowed = TRIP_TRANSITIONS[from];
  if (!allowed.includes(to)) {
    throw new AppError({
      statusCode: 409,
      code: 'INVALID_TRIP_TRANSITION',
      message: `Cannot transition trip from ${from} to ${to}.`,
      details: { from, to, allowed },
    });
  }
}

export function assertPaymentTransition(from: PaymentStatus, to: PaymentStatus): void {
  const allowed = PAYMENT_TRANSITIONS[from];
  if (!allowed.includes(to)) {
    throw new AppError({
      statusCode: 409,
      code: 'INVALID_PAYMENT_TRANSITION',
      message: `Cannot transition payment from ${from} to ${to}.`,
      details: { from, to, allowed },
    });
  }
}
