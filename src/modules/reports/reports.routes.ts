import { PaymentStatus, Role, ShipmentStatus, TripStatus, VehicleState } from '@prisma/client';
import { Router } from 'express';
import { getPrismaClient } from '../../config/database';
import { ACTIVE_TRIP_STATUSES } from '../../core/constants';
import { requireAuth, requireRole } from '../../middleware/auth';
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

export const reportsRouter = Router();

/**
 * FR-RPT-01..03: All metrics come strictly from PostgreSQL aggregations.
 * Revenue counts verified PAID online payments and COD_SETTLED only.
 */
reportsRouter.get(
  '/overview',
  requireAuth,
  requireRole(Role.ADMIN, Role.DISPATCHER, Role.FLEET_MANAGER),
  asyncHandler(async (_req, res) => {
    const prisma = requireDb();

    const [
      totalShipments,
      deliveredShipments,
      unassignedShipments,
      activeTrips,
      totalVehicles,
      maintenanceVehicles,
      totalDrivers,
      openExceptions,
      verifiedPayments,
      codSettledShipments,
    ] = await Promise.all([
      prisma.shipment.count(),
      prisma.shipment.count({ where: { status: ShipmentStatus.DELIVERED } }),
      prisma.shipment.count({
        where: { status: ShipmentStatus.CONFIRMED, tripLinks: { none: { releasedAt: null } } },
      }),
      prisma.trip.count({ where: { status: { in: [...ACTIVE_TRIP_STATUSES] } } }),
      prisma.vehicle.count(),
      prisma.vehicle.count({ where: { state: VehicleState.IN_MAINTENANCE } }),
      prisma.driverProfile.count(),
      prisma.operationalException.count({ where: { status: 'OPEN' } }),
      prisma.payment.aggregate({
        where: { status: PaymentStatus.PAID },
        _sum: { amountPaisa: true, refundedAmountPaisa: true },
      }),
      prisma.shipment.aggregate({
        where: { paymentStatus: PaymentStatus.COD_SETTLED },
        _sum: { pricePaisa: true },
      }),
    ]);

    const onlineNetPaisa =
      (verifiedPayments._sum.amountPaisa ?? 0n) - (verifiedPayments._sum.refundedAmountPaisa ?? 0n);
    const codPaisa = codSettledShipments._sum.pricePaisa ?? 0n;

    sendSuccess(res, {
      shipments: {
        total: totalShipments,
        delivered: deliveredShipments,
        unassigned: unassignedShipments,
      },
      trips: { active: activeTrips },
      fleet: {
        totalVehicles,
        maintenanceVehicles,
        activeVehicles: totalVehicles - maintenanceVehicles,
        totalDrivers,
      },
      exceptions: { open: openExceptions },
      revenue: {
        currency: 'BDT',
        verifiedOnlinePaisa: onlineNetPaisa,
        codSettledPaisa: codPaisa,
        totalVerifiedPaisa: onlineNetPaisa + codPaisa,
      },
      generatedAt: new Date().toISOString(),
    });
  }),
);

reportsRouter.get(
  '/operations',
  requireAuth,
  requireRole(Role.ADMIN, Role.DISPATCHER),
  asyncHandler(async (_req, res) => {
    const prisma = requireDb();
    const [shipmentsByStatus, tripsByStatus] = await Promise.all([
      prisma.shipment.groupBy({ by: ['status'], _count: { id: true } }),
      prisma.trip.groupBy({ by: ['status'], _count: { id: true } }),
    ]);

    sendSuccess(res, {
      shipmentsByStatus: shipmentsByStatus.map((row) => ({
        status: row.status,
        count: row._count.id,
      })),
      tripsByStatus: tripsByStatus.map((row) => ({ status: row.status, count: row._count.id })),
    });
  }),
);

reportsRouter.get(
  '/fleet',
  requireAuth,
  requireRole(Role.ADMIN, Role.FLEET_MANAGER),
  asyncHandler(async (_req, res) => {
    const prisma = requireDb();
    const [vehiclesByState, maintenanceCost, vehicles] = await Promise.all([
      prisma.vehicle.groupBy({ by: ['state'], _count: { id: true } }),
      prisma.maintenance.aggregate({ _sum: { costPaisa: true }, _count: { id: true } }),
      prisma.vehicle.findMany({
        select: {
          id: true,
          regNo: true,
          name: true,
          state: true,
          odometerKm: true,
          nextServiceOdoKm: true,
          nextServiceDate: true,
        },
      }),
    ]);

    const now = new Date();
    const maintenanceDueCount = vehicles.filter(
      (v) =>
        (v.nextServiceOdoKm !== null && v.odometerKm >= v.nextServiceOdoKm) ||
        (v.nextServiceDate !== null && v.nextServiceDate <= now),
    ).length;

    sendSuccess(res, {
      vehiclesByState: vehiclesByState.map((row) => ({ state: row.state, count: row._count.id })),
      maintenanceRecords: maintenanceCost._count.id,
      totalMaintenanceCostPaisa: maintenanceCost._sum.costPaisa ?? 0n,
      maintenanceDueCount,
      currency: 'BDT',
    });
  }),
);

reportsRouter.get(
  '/revenue',
  requireAuth,
  requireRole(Role.ADMIN),
  asyncHandler(async (_req, res) => {
    const prisma = requireDb();
    const payments = await prisma.payment.findMany({
      where: { status: { in: [PaymentStatus.PAID, PaymentStatus.REFUNDED] } },
      select: { amountPaisa: true, refundedAmountPaisa: true, paidAt: true, createdAt: true },
      orderBy: { createdAt: 'asc' },
    });

    const dailyMap = new Map<string, bigint>();
    for (const payment of payments) {
      const dateKey = (payment.paidAt ?? payment.createdAt).toISOString().slice(0, 10);
      const net = payment.amountPaisa - payment.refundedAmountPaisa;
      dailyMap.set(dateKey, (dailyMap.get(dateKey) ?? 0n) + net);
    }

    sendSuccess(res, {
      currency: 'BDT',
      series: Array.from(dailyMap.entries()).map(([date, netPaisa]) => ({ date, netPaisa })),
    });
  }),
);

reportsRouter.get(
  '/drivers',
  requireAuth,
  requireRole(Role.ADMIN, Role.FLEET_MANAGER, Role.DISPATCHER),
  asyncHandler(async (_req, res) => {
    const prisma = requireDb();
    const drivers = await prisma.driverProfile.findMany({
      include: {
        user: { select: { name: true, isActive: true } },
        trips: { select: { status: true } },
      },
    });

    sendSuccess(
      res,
      drivers.map((driver) => ({
        id: driver.id,
        name: driver.user.name,
        licenceNo: driver.licenceNo,
        licenceClass: driver.licenceClass,
        licenceExpiry: driver.licenceExpiry,
        dutyState: driver.dutyState,
        completedTrips: driver.trips.filter((t) => t.status === TripStatus.COMPLETED).length,
        activeTrips: driver.trips.filter((t) => ACTIVE_TRIP_STATUSES.includes(t.status)).length,
      })),
    );
  }),
);
