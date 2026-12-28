import { PrismaClient } from '@prisma/client';
import { AppError } from '../utils/appError';
import { env } from './env';

let prismaInstance: PrismaClient | null = null;

/**
 * Returns the singleton PrismaClient instance when DATABASE_URL is configured.
 * Keeping instantiation lazy allows health checks and unit tests to run before
 * a database URL is provisioned.
 */
export function getPrismaClient(): PrismaClient | null {
  if (!env.DATABASE_URL) {
    return null;
  }

  if (!prismaInstance) {
    prismaInstance = new PrismaClient({
      log: env.NODE_ENV === 'development' ? ['warn', 'error'] : ['error'],
    });
  }

  return prismaInstance;
}

/**
 * Returns the active PrismaClient or throws a consistent 503 AppError when
 * DATABASE_URL is not configured. Shared across all route and service modules.
 */
export function requireDb(): PrismaClient {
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

export type DatabaseReadiness =
  | { status: 'ready' }
  | { status: 'not_configured'; message: string }
  | { status: 'unavailable'; message: string };

export async function checkDatabaseReadiness(): Promise<DatabaseReadiness> {
  const prisma = getPrismaClient();

  if (!prisma) {
    return {
      status: 'not_configured',
      message: 'DATABASE_URL is not configured yet.',
    };
  }

  try {
    await prisma.$queryRaw`SELECT 1`;
    return { status: 'ready' };
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'Unknown database error';
    return {
      status: 'unavailable',
      message: reason,
    };
  }
}

export async function disconnectDatabase(): Promise<void> {
  if (prismaInstance) {
    await prismaInstance.$disconnect();
    prismaInstance = null;
  }
}
