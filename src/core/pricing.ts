export interface GeoPoint {
  lat: number;
  lng: number;
}

export interface RateConfig {
  id: string;
  name: string;
  baseFeePaisa: bigint;
  perKmPaisa: bigint;
  perKgPaisa: bigint;
  dimDivisorMl: number;
  currency: string;
}

export interface QuoteInput {
  pickup: GeoPoint;
  dropoff: GeoPoint;
  weightG: number;
  volumeMl: number;
  rate: RateConfig;
}

export interface QuoteResult {
  estimatedDistanceM: number;
  billableWeightG: number;
  baseFeePaisa: bigint;
  distanceChargePaisa: bigint;
  weightChargePaisa: bigint;
  totalPaisa: bigint;
  currency: string;
  distanceMethod: 'haversine_x1.3_estimate';
  snapshot: Record<string, string | number>;
}

const EARTH_RADIUS_M = 6_371_000;
const ROUTE_ESTIMATE_MULTIPLIER = 1.3;

function toRadians(deg: number): number {
  return (deg * Math.PI) / 180;
}

/**
 * Great-circle Haversine distance in integer metres (rounded up).
 */
export function haversineDistanceM(from: GeoPoint, to: GeoPoint): number {
  const dLat = toRadians(to.lat - from.lat);
  const dLng = toRadians(to.lng - from.lng);
  const lat1 = toRadians(from.lat);
  const lat2 = toRadians(to.lat);

  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));

  return Math.max(100, Math.ceil(EARTH_RADIUS_M * c));
}

function ceilDivBigInt(numerator: bigint, denominator: bigint): bigint {
  if (numerator <= 0n) {
    return 0n;
  }
  return (numerator + denominator - 1n) / denominator;
}

/**
 * Authoritative server-side quote calculation using integer grams, ml, metres, and BigInt paisa.
 * Matches docs/FleetOrbit-Documentation.md Section 9.2 (BR-12).
 */
export function calculateQuote(input: QuoteInput): QuoteResult {
  const { pickup, dropoff, weightG, volumeMl, rate } = input;
  const dimDivisor = Math.max(1, rate.dimDivisorMl);
  const dimensionalWeightG = Math.ceil(volumeMl / dimDivisor);
  const billableWeightG = Math.max(weightG, dimensionalWeightG);

  const directDistanceM = haversineDistanceM(pickup, dropoff);
  const estimatedDistanceM = Math.ceil(directDistanceM * ROUTE_ESTIMATE_MULTIPLIER);

  const distanceChargePaisa = ceilDivBigInt(BigInt(estimatedDistanceM) * rate.perKmPaisa, 1000n);
  const weightChargePaisa = ceilDivBigInt(BigInt(billableWeightG) * rate.perKgPaisa, 1000n);
  const totalPaisa = rate.baseFeePaisa + distanceChargePaisa + weightChargePaisa;

  return {
    estimatedDistanceM,
    billableWeightG,
    baseFeePaisa: rate.baseFeePaisa,
    distanceChargePaisa,
    weightChargePaisa,
    totalPaisa,
    currency: rate.currency,
    distanceMethod: 'haversine_x1.3_estimate',
    snapshot: {
      rateId: rate.id,
      rateName: rate.name,
      currency: rate.currency,
      dimDivisorMl: dimDivisor,
      baseFeePaisa: rate.baseFeePaisa.toString(),
      perKmPaisa: rate.perKmPaisa.toString(),
      perKgPaisa: rate.perKgPaisa.toString(),
      distanceChargePaisa: distanceChargePaisa.toString(),
      weightChargePaisa: weightChargePaisa.toString(),
      totalPaisa: totalPaisa.toString(),
      estimatedDistanceM,
      billableWeightG,
      actualWeightG: weightG,
      volumeMl,
      distanceMethod: 'haversine_x1.3_estimate',
    },
  };
}
