-- Partial unique indexes guaranteeing concurrency-safe resource exclusivity
-- Apply this SQL migration after initial Prisma schema tables are created.
-- Matches docs/FleetOrbit-Documentation.md Section 8.1 (BR-04, BR-05, BR-06).

CREATE UNIQUE INDEX IF NOT EXISTS one_active_trip_per_vehicle
ON "Trip"("vehicleId")
WHERE "vehicleId" IS NOT NULL
  AND "status" IN ('ASSIGNED', 'ACCEPTED', 'IN_PROGRESS', 'PAUSED');

CREATE UNIQUE INDEX IF NOT EXISTS one_active_trip_per_driver
ON "Trip"("driverId")
WHERE "driverId" IS NOT NULL
  AND "status" IN ('ASSIGNED', 'ACCEPTED', 'IN_PROGRESS', 'PAUSED');

CREATE UNIQUE INDEX IF NOT EXISTS one_open_trip_per_shipment
ON "TripShipment"("shipmentId")
WHERE "releasedAt" IS NULL;
