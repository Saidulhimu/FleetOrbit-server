import { AppError } from '../utils/appError';

export interface LoadItem {
  weightG: number;
  volumeMl: number;
}

export interface VehicleCapacity {
  maxWeightG: number;
  maxVolumeMl: number;
}

export interface LoadSummary {
  totalWeightG: number;
  totalVolumeMl: number;
  weightUtilizationPct: number;
  volumeUtilizationPct: number;
  overflowWeightG: number;
  overflowVolumeMl: number;
  fitsWeight: boolean;
  fitsVolume: boolean;
  fits: boolean;
}

/**
 * Conservative whole-trip capacity calculation using exact integer grams and millilitres.
 * Never uses floating-point equality checks (BR-01, BR-02, BR-03).
 */
export function evaluateLoad(items: readonly LoadItem[], capacity: VehicleCapacity): LoadSummary {
  const totalWeightG = items.reduce((sum, item) => sum + item.weightG, 0);
  const totalVolumeMl = items.reduce((sum, item) => sum + item.volumeMl, 0);

  const overflowWeightG = Math.max(0, totalWeightG - capacity.maxWeightG);
  const overflowVolumeMl = Math.max(0, totalVolumeMl - capacity.maxVolumeMl);

  const fitsWeight = totalWeightG <= capacity.maxWeightG;
  const fitsVolume = totalVolumeMl <= capacity.maxVolumeMl;

  const weightUtilizationPct =
    capacity.maxWeightG > 0 ? Math.round((totalWeightG / capacity.maxWeightG) * 1000) / 10 : 0;
  const volumeUtilizationPct =
    capacity.maxVolumeMl > 0 ? Math.round((totalVolumeMl / capacity.maxVolumeMl) * 1000) / 10 : 0;

  return {
    totalWeightG,
    totalVolumeMl,
    weightUtilizationPct,
    volumeUtilizationPct,
    overflowWeightG,
    overflowVolumeMl,
    fitsWeight,
    fitsVolume,
    fits: fitsWeight && fitsVolume,
  };
}

export function assertCapacity(items: readonly LoadItem[], capacity: VehicleCapacity): LoadSummary {
  const summary = evaluateLoad(items, capacity);

  if (!summary.fitsWeight) {
    throw new AppError({
      statusCode: 422,
      code: 'CAPACITY_WEIGHT_EXCEEDED',
      message: 'Assigned shipment weight exceeds the vehicle maximum payload capacity.',
      details: {
        currentWeightG: summary.totalWeightG,
        maxWeightG: capacity.maxWeightG,
        overflowWeightG: summary.overflowWeightG,
      },
    });
  }

  if (!summary.fitsVolume) {
    throw new AppError({
      statusCode: 422,
      code: 'CAPACITY_VOLUME_EXCEEDED',
      message: 'Assigned shipment volume exceeds the vehicle configured cargo volume.',
      details: {
        currentVolumeMl: summary.totalVolumeMl,
        maxVolumeMl: capacity.maxVolumeMl,
        overflowVolumeMl: summary.overflowVolumeMl,
      },
    });
  }

  return summary;
}

export interface DemandShipment extends LoadItem {
  id: string;
}

export interface CandidateVehicle extends VehicleCapacity {
  id: string;
  name: string;
}

export interface LoadSuggestionResult {
  assignments: Array<{
    vehicleId: string;
    vehicleName: string;
    shipmentIds: string[];
    load: LoadSummary;
  }>;
  unassignedShipmentIds: string[];
}

/**
 * Deterministic First-Fit-Decreasing heuristic for OrbitAI load recommendations (Section 14.4).
 * Never authoritative — confirmed proposals must still run transactional backend checks.
 */
export function suggestLoadDeterministic(
  shipments: readonly DemandShipment[],
  vehicles: readonly CandidateVehicle[],
): LoadSuggestionResult {
  if (vehicles.length === 0) {
    return {
      assignments: [],
      unassignedShipmentIds: shipments.map((s) => s.id),
    };
  }

  const maxVehicleWeight = Math.max(...vehicles.map((v) => v.maxWeightG), 1);
  const maxVehicleVolume = Math.max(...vehicles.map((v) => v.maxVolumeMl), 1);

  const sortedShipments = [...shipments].sort((a, b) => {
    const demandA = Math.max(a.weightG / maxVehicleWeight, a.volumeMl / maxVehicleVolume);
    const demandB = Math.max(b.weightG / maxVehicleWeight, b.volumeMl / maxVehicleVolume);
    return demandB - demandA;
  });

  const buckets = vehicles.map((vehicle) => ({
    vehicle,
    items: [] as DemandShipment[],
  }));

  const unassignedShipmentIds: string[] = [];

  for (const shipment of sortedShipments) {
    let placed = false;

    for (const bucket of buckets) {
      const candidateLoad = evaluateLoad([...bucket.items, shipment], bucket.vehicle);
      if (candidateLoad.fits) {
        bucket.items.push(shipment);
        placed = true;
        break;
      }
    }

    if (!placed) {
      unassignedShipmentIds.push(shipment.id);
    }
  }

  const assignments = buckets
    .filter((bucket) => bucket.items.length > 0)
    .map((bucket) => ({
      vehicleId: bucket.vehicle.id,
      vehicleName: bucket.vehicle.name,
      shipmentIds: bucket.items.map((item) => item.id),
      load: evaluateLoad(bucket.items, bucket.vehicle),
    }));

  return { assignments, unassignedShipmentIds };
}
