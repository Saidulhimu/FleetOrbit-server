import 'dotenv/config';
import bcrypt from 'bcryptjs';
import {
  DutyState,
  EmploymentStatus,
  LicenceClass,
  MaintenanceState,
  MaintenanceType,
  PaymentMethod,
  PaymentStatus,
  PrismaClient,
  Role,
  ServiceType,
  ShipmentStatus,
  VehicleState,
  VehicleType,
} from '@prisma/client';

const prisma = new PrismaClient();

/**
 * Repeatable demo seed for local development and evaluation.
 * Credentials are read from environment variables with explicit dev-only fallbacks.
 * Never use demo credentials in production.
 */
async function main(): Promise<void> {
  const demoPassword = process.env.SEED_DEMO_PASSWORD;
  if (process.env.NODE_ENV === 'production' && !demoPassword) {
    throw new Error('SEED_DEMO_PASSWORD must be explicitly set when seeding in production.');
  }

  const passwordHash = await bcrypt.hash(demoPassword ?? 'FleetOrbit#2026', 10);

  const admin = await prisma.user.upsert({
    where: { email: 'admin@fleetorbit.local' },
    update: {},
    create: {
      name: 'System Admin',
      email: 'admin@fleetorbit.local',
      passwordHash,
      phone: '+8801700000001',
      role: Role.ADMIN,
    },
  });

  const dispatcher = await prisma.user.upsert({
    where: { email: 'dispatcher@fleetorbit.local' },
    update: {},
    create: {
      name: 'Tariq Mahmud (Dispatcher)',
      email: 'dispatcher@fleetorbit.local',
      passwordHash,
      phone: '+8801700000002',
      role: Role.DISPATCHER,
    },
  });

  const fleetManager = await prisma.user.upsert({
    where: { email: 'fleet@fleetorbit.local' },
    update: {},
    create: {
      name: 'Nadia Rahman (Fleet Manager)',
      email: 'fleet@fleetorbit.local',
      passwordHash,
      phone: '+8801700000003',
      role: Role.FLEET_MANAGER,
    },
  });

  const driverOneUser = await prisma.user.upsert({
    where: { email: 'driver1@fleetorbit.local' },
    update: {},
    create: {
      name: 'Kamrul Hasan (Driver)',
      email: 'driver1@fleetorbit.local',
      passwordHash,
      phone: '+8801700000004',
      role: Role.DRIVER,
    },
  });

  const driverTwoUser = await prisma.user.upsert({
    where: { email: 'driver2@fleetorbit.local' },
    update: {},
    create: {
      name: 'Rafiq Islam (Expired Licence Demo)',
      email: 'driver2@fleetorbit.local',
      passwordHash,
      phone: '+8801700000005',
      role: Role.DRIVER,
    },
  });

  const customer = await prisma.user.upsert({
    where: { email: 'customer@fleetorbit.local' },
    update: {},
    create: {
      name: 'Ayesha Siddika (Customer)',
      email: 'customer@fleetorbit.local',
      passwordHash,
      phone: '+8801700000006',
      role: Role.CUSTOMER,
    },
  });

  await prisma.driverProfile.upsert({
    where: { userId: driverOneUser.id },
    update: {},
    create: {
      userId: driverOneUser.id,
      licenceNo: 'DH-DRV-2026-001',
      licenceClass: LicenceClass.HEAVY,
      licenceExpiry: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000),
      employmentStatus: EmploymentStatus.ACTIVE,
      dutyState: DutyState.ON_DUTY,
      emergencyContact: '+8801800000004',
    },
  });

  await prisma.driverProfile.upsert({
    where: { userId: driverTwoUser.id },
    update: {},
    create: {
      userId: driverTwoUser.id,
      licenceNo: 'DH-DRV-2020-009',
      licenceClass: LicenceClass.LIGHT,
      licenceExpiry: new Date('2025-01-15T00:00:00.000Z'),
      employmentStatus: EmploymentStatus.ACTIVE,
      dutyState: DutyState.ON_DUTY,
      emergencyContact: '+8801800000005',
    },
  });

  await prisma.vehicle.upsert({
    where: { regNo: 'DHAKA-METRO-TA-11-2041' },
    update: {},
    create: {
      regNo: 'DHAKA-METRO-TA-11-2041',
      name: 'Orbit Hauler 1000',
      type: VehicleType.TRUCK_SMALL,
      make: 'Isuzu',
      model: 'NPR 71',
      requiredLicence: LicenceClass.MEDIUM,
      maxWeightG: 1_000_000, // 1,000 kg
      maxVolumeMl: 4_000_000, // 4,000 L
      state: VehicleState.ACTIVE,
      odometerKm: 42_500,
      nextServiceOdoKm: 50_000,
      nextServiceDate: new Date(Date.now() + 60 * 24 * 60 * 60 * 1000),
    },
  });

  const maintVehicle = await prisma.vehicle.upsert({
    where: { regNo: 'DHAKA-METRO-DA-14-8820' },
    update: {},
    create: {
      regNo: 'DHAKA-METRO-DA-14-8820',
      name: 'Orbit Van 500 (Maintenance)',
      type: VehicleType.VAN,
      make: 'Toyota',
      model: 'HiAce Cargo',
      requiredLicence: LicenceClass.LIGHT,
      maxWeightG: 500_000,
      maxVolumeMl: 2_500_000,
      state: VehicleState.IN_MAINTENANCE,
      odometerKm: 68_120,
      nextServiceOdoKm: 68_000,
    },
  });

  await prisma.vehicle.upsert({
    where: { regNo: 'DHAKA-METRO-TA-12-0099' },
    update: {},
    create: {
      regNo: 'DHAKA-METRO-TA-12-0099',
      name: 'Orbit Heavy 2500',
      type: VehicleType.TRUCK_MEDIUM,
      make: 'Tata',
      model: 'LPT 1109',
      requiredLicence: LicenceClass.HEAVY,
      maxWeightG: 2_500_000,
      maxVolumeMl: 10_000_000,
      state: VehicleState.ACTIVE,
      odometerKm: 18_300,
      nextServiceOdoKm: 25_000,
    },
  });

  const existingMaint = await prisma.maintenance.findFirst({
    where: { vehicleId: maintVehicle.id, state: MaintenanceState.IN_PROGRESS },
  });

  if (!existingMaint) {
    await prisma.maintenance.create({
      data: {
        vehicleId: maintVehicle.id,
        reportedById: fleetManager.id,
        type: MaintenanceType.ROUTINE,
        description: 'Brake pad replacement and 68,000 km inspection',
        state: MaintenanceState.IN_PROGRESS,
        startedAt: new Date(),
        dueOdometerKm: 68_000,
        costPaisa: 450_000n, // ৳4,500.00
        serviceProvider: 'Tejgaon Fleet Garage',
      },
    });
  }

  const existingStandardRate = await prisma.pricingRate.findFirst({
    where: { serviceType: ServiceType.STANDARD, isActive: true },
  });

  if (!existingStandardRate) {
    await prisma.pricingRate.create({
      data: {
        name: 'BDT Standard 2026',
        serviceType: ServiceType.STANDARD,
        baseFeePaisa: 12_000n, // ৳120
        perKmPaisa: 1_500n, // ৳15/km
        perKgPaisa: 2_000n, // ৳20/kg
        dimDivisorMl: 5,
        currency: 'BDT',
        isActive: true,
        createdById: admin.id,
      },
    });
  }

  const existingExpressRate = await prisma.pricingRate.findFirst({
    where: { serviceType: ServiceType.EXPRESS, isActive: true },
  });

  if (!existingExpressRate) {
    await prisma.pricingRate.create({
      data: {
        name: 'BDT Express 2026',
        serviceType: ServiceType.EXPRESS,
        baseFeePaisa: 25_000n, // ৳250
        perKmPaisa: 2_200n, // ৳22/km
        perKgPaisa: 3_000n, // ৳30/kg
        dimDivisorMl: 5,
        currency: 'BDT',
        isActive: true,
        createdById: admin.id,
      },
    });
  }

  const demoShipments = [
    {
      trackingCode: 'FO-DEMO-700KG-A',
      weightG: 700_000,
      volumeMl: 1_800_000,
      description: 'Garment cartons (Demo 700 kg — fits Orbit Hauler 1000)',
      dropoffAddress: 'Agrabad Commercial Area, Chattogram',
      dropoffCity: 'Chattogram',
      dropoffLat: 22.3264,
      dropoffLng: 91.8123,
    },
    {
      trackingCode: 'FO-DEMO-500KG-B',
      weightG: 500_000,
      volumeMl: 1_200_000,
      description: 'Electronics pallets (Demo 500 kg — triggers 200 kg overflow with A)',
      dropoffAddress: 'Station Road Hub, Chattogram',
      dropoffCity: 'Chattogram',
      dropoffLat: 22.3351,
      dropoffLng: 91.8325,
    },
  ];

  for (const item of demoShipments) {
    const existing = await prisma.shipment.findUnique({ where: { trackingCode: item.trackingCode } });
    if (!existing) {
      const shipment = await prisma.shipment.create({
        data: {
          trackingCode: item.trackingCode,
          customerId: customer.id,
          serviceType: ServiceType.STANDARD,
          status: ShipmentStatus.CONFIRMED,
          paymentMethod: PaymentMethod.COD,
          paymentStatus: PaymentStatus.COD_DUE,
          pickupAddress: 'Tejgaon Industrial Area, Dhaka',
          pickupCity: 'Dhaka',
          pickupLat: 23.7644,
          pickupLng: 90.3917,
          dropoffAddress: item.dropoffAddress,
          dropoffCity: item.dropoffCity,
          dropoffLat: item.dropoffLat,
          dropoffLng: item.dropoffLng,
          receiverName: 'Demo Receiver',
          receiverPhone: '+8801900000099',
          description: item.description,
          packageCount: 4,
          weightG: item.weightG,
          volumeMl: item.volumeMl,
          pricePaisa: 185_000n,
          currency: 'BDT',
          estimatedDistM: 250_000,
          billableWeightG: item.weightG,
          pricingSnapshot: {
            rateName: 'BDT Standard 2026',
            baseFeePaisa: '12000',
            perKmPaisa: '1500',
            perKgPaisa: '2000',
            seededDemo: true,
          },
        },
      });

      await prisma.shipmentStatusEvent.create({
        data: {
          shipmentId: shipment.id,
          fromStatus: null,
          toStatus: ShipmentStatus.CONFIRMED,
          actorId: dispatcher.id,
          reason: 'Seeded demo shipment awaiting dispatch',
        },
      });
    }
  }

  console.log('Fleet Orbit demo seed completed successfully.');
}

main()
  .catch((error: unknown) => {
    console.error('Seed failed:', error);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
