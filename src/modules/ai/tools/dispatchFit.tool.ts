import {
  DutyState,
  EmploymentStatus,
  ShipmentStatus,
  VehicleState,
  type PrismaClient,
} from '@prisma/client';
import { ACTIVE_TRIP_STATUSES, isLicenceCompatible } from '../../../core/constants';
import { evaluateLoad } from '../../../core/capacity';
import type { AgentEvidence } from '../agent';

export interface LoadFitCandidateMatch {
  vehicleId: string;
  vehicleName: string;
  regNo: string;
  remainingWeightKg: number;
  remainingVolumeL: number;
  weightUtilizationPct: number;
  volumeUtilizationPct: number;
  driverId: string | null;
  driverName: string | null;
  driverLicenceClass: string | null;
}

export interface ExcludedVehicleSummary {
  vehicleName: string;
  regNo: string;
  reasons: string[];
}

export interface DispatchFitFactsResult {
  evidence: AgentEvidence[];
  dataVersion: string;
  totalWeightKg: number;
  totalVolumeL: number;
  shipmentCount: number;
  topMatch: LoadFitCandidateMatch | null;
  eligibleVehicles: LoadFitCandidateMatch[];
  excludedVehicles: ExcludedVehicleSummary[];
  eligibleCount: number;
  excludedCount: number;
}

export function normalizeKgToGrams(kg: number): number {
  return Math.max(0, Math.round(kg * 1000));
}

export async function gatherDispatchFitFacts(
  prisma: PrismaClient,
  shipmentIds?: string[],
): Promise<DispatchFitFactsResult> {
  const shipmentWhere =
    shipmentIds && shipmentIds.length > 0
      ? {
          id: { in: shipmentIds },
          status: ShipmentStatus.CONFIRMED,
          tripLinks: { none: { releasedAt: null } },
        }
      : {
          status: ShipmentStatus.CONFIRMED,
          tripLinks: { none: { releasedAt: null } },
        };

  const [shipments, vehicles, drivers] = await Promise.all([
    prisma.shipment.findMany({
      where: shipmentWhere,
      select: {
        id: true,
        trackingCode: true,
        weightG: true,
        volumeMl: true,
        pickupCity: true,
        dropoffCity: true,
        updatedAt: true,
      },
      orderBy: { createdAt: 'asc' },
      take: 25,
    }),
    prisma.vehicle.findMany({
      include: {
        trips: {
          where: { status: { in: [...ACTIVE_TRIP_STATUSES] } },
          select: { id: true, code: true },
        },
      },
      orderBy: { maxWeightG: 'asc' },
    }),
    prisma.driverProfile.findMany({
      include: {
        user: { select: { name: true, isActive: true } },
        trips: {
          where: { status: { in: [...ACTIVE_TRIP_STATUSES] } },
          select: { id: true, code: true },
        },
      },
    }),
  ]);

  const now = new Date();
  const totalWeightG = shipments.reduce((sum, s) => sum + s.weightG, 0);
  const totalVolumeMl = shipments.reduce((sum, s) => sum + s.volumeMl, 0);
  const totalWeightKg = Math.round(totalWeightG / 10) / 100;
  const totalVolumeL = Math.round(totalVolumeMl / 10) / 100;

  const evidence: AgentEvidence[] = [];
  const pushEvidence = (text: string, modelText: string, category: string) => {
    if (evidence.length < 12) {
      evidence.push({ id: `E${evidence.length + 1}`, text, modelText, category });
    }
  };

  if (shipments.length === 0) {
    return {
      evidence: [],
      dataVersion: 'empty',
      totalWeightKg: 0,
      totalVolumeL: 0,
      shipmentCount: 0,
      topMatch: null,
      eligibleVehicles: [],
      excludedVehicles: [],
      eligibleCount: 0,
      excludedCount: 0,
    };
  }

  const routeSummary = [...new Set(shipments.map((s) => `${s.pickupCity}->${s.dropoffCity}`))]
    .slice(0, 3)
    .join(', ');
  pushEvidence(
    `Load request: ${shipments.length} confirmed shipment(s), total ${totalWeightKg} kg and ${totalVolumeL} L (${routeSummary}).`,
    `Load request: ${shipments.length} confirmed shipment(s), total ${totalWeightKg} kg and ${totalVolumeL} L.`,
    'LOAD',
  );

  const eligibleMatches: LoadFitCandidateMatch[] = [];
  const excludedVehicles: ExcludedVehicleSummary[] = [];
  let excludedCount = 0;

  const availableDrivers = drivers.filter(
    (d) =>
      d.user.isActive &&
      d.employmentStatus === EmploymentStatus.ACTIVE &&
      d.dutyState === DutyState.ON_DUTY &&
      d.licenceExpiry > now &&
      d.trips.length === 0,
  );

  let vehicleAliasSeq = 0;
  const driverAliasMap = new Map<string, string>();
  const getDriverAlias = (id: string) => {
    let alias = driverAliasMap.get(id);
    if (!alias) {
      alias = `Driver-${driverAliasMap.size + 1}`;
      driverAliasMap.set(id, alias);
    }
    return alias;
  };

  for (const vehicle of vehicles) {
    vehicleAliasSeq += 1;
    const vehicleAlias = `Vehicle-${vehicleAliasSeq}`;
    const activeTrip = vehicle.trips[0];
    const load = evaluateLoad([{ weightG: totalWeightG, volumeMl: totalVolumeMl }], vehicle);
    const maxKg = Math.round(vehicle.maxWeightG / 1000);
    const maxL = Math.round(vehicle.maxVolumeMl / 1000);
    const remKg = Math.max(0, Math.round((vehicle.maxWeightG - totalWeightG) / 10) / 100);
    const remL = Math.max(0, Math.round((vehicle.maxVolumeMl - totalVolumeMl) / 10) / 100);

    const reasons: string[] = [];
    if (vehicle.state === VehicleState.IN_MAINTENANCE) reasons.push('locked in maintenance');
    if (vehicle.state === VehicleState.RETIRED) reasons.push('retired');
    if (activeTrip) reasons.push(`busy on active trip ${activeTrip.code}`);
    if (!load.fitsWeight) {
      reasons.push(`overweight by ${Math.round(load.overflowWeightG / 10) / 100} kg`);
    }
    if (!load.fitsVolume) {
      reasons.push(`over volume by ${Math.round(load.overflowVolumeMl / 10) / 100} L`);
    }

    if (reasons.length > 0) {
      excludedCount += 1;
      excludedVehicles.push({
        vehicleName: vehicle.name,
        regNo: vehicle.regNo,
        reasons,
      });
      const sanitizedReasons = reasons.map((r) =>
        r.startsWith('busy on active trip') ? 'assigned to an active trip' : r,
      );
      pushEvidence(
        `Excluded ${vehicle.name} (${vehicle.regNo}, max ${maxKg} kg / ${maxL} L): ${reasons.join('; ')}.`,
        `Excluded ${vehicleAlias} (max ${maxKg} kg / ${maxL} L): ${sanitizedReasons.join('; ')}.`,
        'EXCLUDED',
      );
      continue;
    }

    const matchingDriver = availableDrivers.find((d) =>
      isLicenceCompatible(d.licenceClass, vehicle.requiredLicence),
    );

    eligibleMatches.push({
      vehicleId: vehicle.id,
      vehicleName: vehicle.name,
      regNo: vehicle.regNo,
      remainingWeightKg: remKg,
      remainingVolumeL: remL,
      weightUtilizationPct: load.weightUtilizationPct,
      volumeUtilizationPct: load.volumeUtilizationPct,
      driverId: matchingDriver?.id ?? null,
      driverName: matchingDriver?.user.name ?? null,
      driverLicenceClass: matchingDriver?.licenceClass ?? null,
    });

    pushEvidence(
      `ELIGIBLE ${vehicle.name} (${vehicle.regNo}): ${remKg} kg and ${remL} L remaining (${load.weightUtilizationPct}% wt, ${load.volumeUtilizationPct}% vol). Needs ${vehicle.requiredLicence} licence${matchingDriver ? `; available driver: ${matchingDriver.user.name} (${matchingDriver.licenceClass})` : '; no free compatible driver'}.`,
      `ELIGIBLE ${vehicleAlias}: ${remKg} kg and ${remL} L remaining (${load.weightUtilizationPct}% wt, ${load.volumeUtilizationPct}% vol). Needs ${vehicle.requiredLicence} licence${matchingDriver ? `; free compatible driver: ${getDriverAlias(matchingDriver.id)} (${matchingDriver.licenceClass})` : '; no free compatible driver'}.`,
      'ELIGIBLE',
    );
  }

  // Prefer eligible vehicle WITH a free compatible driver, then best (highest safe) weight fit.
  eligibleMatches.sort((a, b) => {
    const driverDiff = Number(Boolean(b.driverId)) - Number(Boolean(a.driverId));
    if (driverDiff !== 0) return driverDiff;
    return b.weightUtilizationPct - a.weightUtilizationPct;
  });

  const dataVersion = [
    shipments.map((s) => `${s.id}:${s.weightG}:${s.volumeMl}`).join(','),
    vehicles.map((v) => `${v.state}:${v.trips.length}`).join(','),
    drivers.map((d) => `${d.dutyState}:${d.trips.length}:${d.licenceExpiry > now}`).join(','),
  ].join('|');

  return {
    evidence,
    dataVersion: dataVersion.slice(0, 180),
    totalWeightKg,
    totalVolumeL,
    shipmentCount: shipments.length,
    topMatch: eligibleMatches[0] ?? null,
    eligibleVehicles: eligibleMatches.slice(0, 4),
    excludedVehicles: excludedVehicles.slice(0, 4),
    eligibleCount: eligibleMatches.length,
    excludedCount,
  };
}
