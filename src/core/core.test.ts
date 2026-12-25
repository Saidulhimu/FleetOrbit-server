import { PaymentStatus, ShipmentStatus, TripStatus } from '@prisma/client';
import { describe, expect, it } from 'vitest';
import { assertCapacity, evaluateLoad, suggestLoadDeterministic } from './capacity';
import { calculateQuote } from './pricing';
import {
  assertPaymentTransition,
  assertShipmentTransition,
  assertTripTransition,
} from './stateMachines';
import { generateSixDigitOtp, signToken, verifyToken } from './crypto';

describe('Capacity guardrails (BR-01, BR-02)', () => {
  it('allows exact boundary match and rejects 1g or 1ml overflow', () => {
    const capacity = { maxWeightG: 1_000_000, maxVolumeMl: 4_000_000 };

    expect(() =>
      assertCapacity([{ weightG: 1_000_000, volumeMl: 4_000_000 }], capacity),
    ).not.toThrow();

    expect(() => assertCapacity([{ weightG: 1_000_001, volumeMl: 100 }], capacity)).toThrowError(
      /weight/i,
    );

    expect(() => assertCapacity([{ weightG: 100, volumeMl: 4_000_001 }], capacity)).toThrowError(
      /volume/i,
    );

    const overflow = evaluateLoad(
      [
        { weightG: 700_000, volumeMl: 1_000_000 },
        { weightG: 500_000, volumeMl: 1_000_000 },
      ],
      capacity,
    );
    expect(overflow.fitsWeight).toBe(false);
    expect(overflow.overflowWeightG).toBe(200_000);
  });

  it('suggests deterministic load assignments without exceeding capacity', () => {
    const result = suggestLoadDeterministic(
      [
        { id: 's1', weightG: 700_000, volumeMl: 1_000_000 },
        { id: 's2', weightG: 500_000, volumeMl: 1_000_000 },
        { id: 's3', weightG: 250_000, volumeMl: 500_000 },
      ],
      [
        { id: 'v1', name: 'Hauler 1000', maxWeightG: 1_000_000, maxVolumeMl: 4_000_000 },
        { id: 'v2', name: 'Van 600', maxWeightG: 600_000, maxVolumeMl: 2_000_000 },
      ],
    );

    expect(result.assignments).toHaveLength(2);
    expect(result.unassignedShipmentIds).toHaveLength(0);
    for (const assignment of result.assignments) {
      expect(assignment.load.fits).toBe(true);
    }
  });
});

describe('Pricing quote engine (BR-12)', () => {
  it('computes integer BigInt paisa quotes using dimensional weight when higher', () => {
    const quote = calculateQuote({
      pickup: { lat: 23.7644, lng: 90.3917 },
      dropoff: { lat: 22.3264, lng: 91.8123 },
      weightG: 5_000, // 5 kg actual
      volumeMl: 50_000, // 50,000 / 5 = 10,000 g (10 kg dimensional)
      rate: {
        id: 'rate_std',
        name: 'BDT Standard 2026',
        baseFeePaisa: 12_000n,
        perKmPaisa: 1_500n,
        perKgPaisa: 2_000n,
        dimDivisorMl: 5,
        currency: 'BDT',
      },
    });

    expect(quote.billableWeightG).toBe(10_000);
    expect(quote.totalPaisa).toBe(
      quote.baseFeePaisa + quote.distanceChargePaisa + quote.weightChargePaisa,
    );
    expect(quote.currency).toBe('BDT');
  });
});

describe('State machines (BR-09, BR-24)', () => {
  it('blocks illegal jumps such as ASSIGNED directly to DELIVERED', () => {
    expect(() =>
      assertShipmentTransition(ShipmentStatus.ASSIGNED, ShipmentStatus.DELIVERED),
    ).toThrowError(/Cannot transition shipment/);

    expect(() =>
      assertShipmentTransition(ShipmentStatus.OUT_FOR_DELIVERY, ShipmentStatus.DELIVERED),
    ).not.toThrow();
  });

  it('enforces valid trip and payment transitions', () => {
    expect(() => assertTripTransition(TripStatus.DRAFT, TripStatus.COMPLETED)).toThrow();
    expect(() => assertTripTransition(TripStatus.DRAFT, TripStatus.ASSIGNED)).not.toThrow();

    expect(() => assertPaymentTransition(PaymentStatus.COD_DUE, PaymentStatus.PAID)).toThrow();
    expect(() =>
      assertPaymentTransition(PaymentStatus.COD_DUE, PaymentStatus.COD_COLLECTED),
    ).not.toThrow();
  });
});

describe('Crypto helpers', () => {
  it('signs and verifies HS256 JWT tokens and generates 6-digit OTPs', () => {
    const secret = 'test_secret_value_long_enough_for_hs256';
    const signed = signToken({ sub: 'user_1', role: 'ADMIN', type: 'access' }, secret, 60);
    const verified = verifyToken(signed.token, secret);

    expect(verified?.sub).toBe('user_1');
    expect(verified?.role).toBe('ADMIN');
    expect(verifyToken(signed.token, 'wrong_secret')).toBeNull();

    const otp = generateSixDigitOtp();
    expect(otp).toMatch(/^\d{6}$/);
  });
});
