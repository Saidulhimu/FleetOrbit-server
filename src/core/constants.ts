import { LicenceClass, Role, TripStatus } from '@prisma/client';

export const ACTIVE_TRIP_STATUSES: readonly TripStatus[] = [
  TripStatus.ASSIGNED,
  TripStatus.ACCEPTED,
  TripStatus.IN_PROGRESS,
  TripStatus.PAUSED,
];

export const STAFF_ROLES: readonly Role[] = [
  Role.ADMIN,
  Role.DISPATCHER,
  Role.FLEET_MANAGER,
  Role.DRIVER,
];

export const LICENCE_RANK: Record<LicenceClass, number> = {
  LIGHT: 1,
  MEDIUM: 2,
  HEAVY: 3,
};

export function isLicenceCompatible(
  driverClass: LicenceClass,
  requiredClass: LicenceClass,
): boolean {
  return LICENCE_RANK[driverClass] >= LICENCE_RANK[requiredClass];
}

export const DEFAULT_PAGE_LIMIT = 20;
export const MAX_PAGE_LIMIT = 100;

export const ACCESS_COOKIE_NAME = 'fo_access_token';
export const REFRESH_COOKIE_NAME = 'fo_refresh_token';
