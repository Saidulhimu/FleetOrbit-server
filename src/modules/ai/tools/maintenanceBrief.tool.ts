import {
  ExceptionStatus,
  MaintenanceState,
  ShipmentStatus,
  VehicleState,
  type PrismaClient,
} from '@prisma/client';
import type { AgentEvidence } from '../agent';

export interface MaintenanceBriefFactsResult {
  evidence: AgentEvidence[];
  dataVersion: string;
  counts: {
    inMaintenance: number;
    overdueServices: number;
    missingFields: number;
    openExceptions: number;
    expiredOrExpiringLicences: number;
    delayedShipments: number;
  };
}

const DELAYED_THRESHOLD_HOURS = 24;

export async function gatherMaintenanceBriefFacts(
  prisma: PrismaClient,
): Promise<MaintenanceBriefFactsResult> {
  const now = new Date();
  const soon30 = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);
  const delayedCutoff = new Date(now.getTime() - DELAYED_THRESHOLD_HOURS * 60 * 60 * 1000);

  const [vehicles, openMaintenance, drivers, openExceptions, activeShipments] = await Promise.all([
    prisma.vehicle.findMany({
      select: {
        id: true,
        name: true,
        regNo: true,
        state: true,
        odometerKm: true,
        nextServiceOdoKm: true,
        nextServiceDate: true,
        insuranceExpiry: true,
        registrationExpiry: true,
        updatedAt: true,
      },
      orderBy: { name: 'asc' },
    }),
    prisma.maintenance.findMany({
      where: {
        state: {
          in: [MaintenanceState.REPORTED, MaintenanceState.SCHEDULED, MaintenanceState.IN_PROGRESS],
        },
      },
      include: { vehicle: { select: { name: true, regNo: true } } },
      orderBy: { dueDate: 'asc' },
      take: 15,
    }),
    prisma.driverProfile.findMany({
      include: { user: { select: { name: true, isActive: true } } },
    }),
    prisma.operationalException.findMany({
      where: { status: ExceptionStatus.OPEN },
      orderBy: { createdAt: 'asc' },
      take: 10,
    }),
    prisma.shipment.findMany({
      where: {
        status: {
          in: [
            ShipmentStatus.ASSIGNED,
            ShipmentStatus.PICKED_UP,
            ShipmentStatus.IN_TRANSIT,
            ShipmentStatus.OUT_FOR_DELIVERY,
          ],
        },
      },
      select: {
        trackingCode: true,
        status: true,
        updatedAt: true,
        statusEvents: {
          orderBy: { createdAt: 'desc' },
          take: 1,
          select: { createdAt: true },
        },
      },
      take: 25,
    }),
  ]);

  const evidence: AgentEvidence[] = [];
  const pushEvidence = (text: string, modelText: string, category: string) => {
    if (evidence.length < 12) {
      evidence.push({ id: `E${evidence.length + 1}`, text, modelText, category });
    }
  };

  let inMaintenance = 0;
  let overdueServices = 0;
  let missingFields = 0;
  const vehicleAliasMap = new Map<string, string>();
  const getVehicleAlias = (key: string) => {
    let alias = vehicleAliasMap.get(key);
    if (!alias) {
      alias = `Vehicle-${vehicleAliasMap.size + 1}`;
      vehicleAliasMap.set(key, alias);
    }
    return alias;
  };
  let driverAliasSeq = 0;

  for (const v of vehicles) {
    const vAlias = getVehicleAlias(v.id);
    if (v.state === VehicleState.IN_MAINTENANCE) {
      inMaintenance += 1;
      pushEvidence(
        `Vehicle ${v.name} (${v.regNo}) is locked IN_MAINTENANCE at odometer ${v.odometerKm} km.`,
        `${vAlias} is locked IN_MAINTENANCE at odometer ${v.odometerKm} km.`,
        'MAINTENANCE',
      );
    }

    const overdueByDate = v.nextServiceDate !== null && v.nextServiceDate <= now;
    const overdueByOdo = v.nextServiceOdoKm !== null && v.odometerKm >= v.nextServiceOdoKm;
    if (overdueByDate || overdueByOdo) {
      overdueServices += 1;
      const reason = [
        overdueByDate && v.nextServiceDate
          ? `service date ${v.nextServiceDate.toISOString().slice(0, 10)} passed`
          : null,
        overdueByOdo && v.nextServiceOdoKm !== null
          ? `odometer ${v.odometerKm} km reached threshold ${v.nextServiceOdoKm} km`
          : null,
      ]
        .filter(Boolean)
        .join(' and ');
      pushEvidence(
        `Overdue service for ${v.name} (${v.regNo}): ${reason}.`,
        `Overdue service for ${vAlias}: ${reason}.`,
        'OVERDUE',
      );
    }

    const missing: string[] = [];
    if (v.nextServiceOdoKm === null) missing.push('Next Service Odometer');
    if (v.nextServiceDate === null) missing.push('Next Service Date');
    if (v.insuranceExpiry === null) missing.push('Insurance Expiry');
    if (v.registrationExpiry === null) missing.push('Registration Expiry');
    if (missing.length > 0) {
      missingFields += 1;
      pushEvidence(
        `${v.name} (${v.regNo}) is missing: ${missing.join(', ')}.`,
        `${vAlias} is missing recorded fields: ${missing.join(', ')}.`,
        'MISSING_DATA',
      );
    }
  }

  for (const m of openMaintenance) {
    const dueLabel = m.dueDate ? m.dueDate.toISOString().slice(0, 10) : 'not recorded';
    const vAlias = getVehicleAlias(m.vehicleId);
    pushEvidence(
      `Open maintenance [${m.state}] ${m.type} for ${m.vehicle.name} (${m.vehicle.regNo}); due date: ${dueLabel}.`,
      `Open maintenance [${m.state}] ${m.type} for ${vAlias}; due date: ${dueLabel}.`,
      'MAINTENANCE',
    );
  }

  let expiredOrExpiringLicences = 0;
  for (const d of drivers) {
    if (d.licenceExpiry <= now) {
      expiredOrExpiringLicences += 1;
      driverAliasSeq += 1;
      pushEvidence(
        `Driver ${d.user.name} (${d.licenceClass}) licence EXPIRED on ${d.licenceExpiry.toISOString().slice(0, 10)}.`,
        `Driver-${driverAliasSeq} (${d.licenceClass}) licence EXPIRED on ${d.licenceExpiry.toISOString().slice(0, 10)}.`,
        'LICENCE',
      );
    } else if (d.licenceExpiry <= soon30) {
      expiredOrExpiringLicences += 1;
      driverAliasSeq += 1;
      pushEvidence(
        `Driver ${d.user.name} (${d.licenceClass}) licence expires soon on ${d.licenceExpiry.toISOString().slice(0, 10)}.`,
        `Driver-${driverAliasSeq} (${d.licenceClass}) licence expires soon on ${d.licenceExpiry.toISOString().slice(0, 10)}.`,
        'LICENCE',
      );
    }
  }

  for (const ex of openExceptions) {
    pushEvidence(
      `OPEN exception [${ex.type}]: ${ex.description.slice(0, 120)}`,
      `OPEN operational exception [${ex.type}].`,
      'EXCEPTION',
    );
  }

  let delayedShipments = 0;
  for (const s of activeShipments) {
    const lastEventAt = s.statusEvents[0]?.createdAt ?? s.updatedAt;
    if (lastEventAt < delayedCutoff) {
      delayedShipments += 1;
      const hoursStale = Math.round((now.getTime() - lastEventAt.getTime()) / (1000 * 60 * 60));
      pushEvidence(
        `Shipment ${s.trackingCode} in ${s.status} has no status update for ~${hoursStale} hours.`,
        `Active shipment #${delayedShipments} in ${s.status} has no status update for ~${hoursStale} hours.`,
        'DELAYED',
      );
    }
  }

  const dataVersion = [
    `v:${vehicles.length}:${inMaintenance}:${overdueServices}:${missingFields}`,
    `m:${openMaintenance.length}`,
    `l:${expiredOrExpiringLicences}`,
    `e:${openExceptions.length}`,
    `d:${delayedShipments}`,
  ].join('|');

  return {
    evidence,
    dataVersion,
    counts: {
      inMaintenance,
      overdueServices,
      missingFields,
      openExceptions: openExceptions.length,
      expiredOrExpiringLicences,
      delayedShipments,
    },
  };
}
