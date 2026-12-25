import { PrismaClient } from '@prisma/client';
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
