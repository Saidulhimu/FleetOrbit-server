import type { Request, Response } from 'express';
import { checkDatabaseReadiness } from '../../config/database';
import { env } from '../../config/env';
import { logger } from '../../utils/logger';
import { sendError, sendSuccess } from '../../utils/response';

export function getHealth(_req: Request, res: Response): void {
  sendSuccess(res, {
    service: 'fleetorbit-server',
    status: 'ok',
    environment: env.NODE_ENV,
    currency: env.DEFAULT_CURRENCY,
    timestamp: new Date().toISOString(),
  });
}

export async function getReadiness(_req: Request, res: Response): Promise<void> {
  const dbStatus = await checkDatabaseReadiness();

  if (dbStatus.status === 'ready') {
    sendSuccess(res, {
      service: 'fleetorbit-server',
      status: 'ready',
      checks: {
        database: 'up',
      },
      timestamp: new Date().toISOString(),
    });
    return;
  }

  if (dbStatus.status === 'not_configured') {
    sendError(res, 503, 'DATABASE_NOT_CONFIGURED', dbStatus.message, {
      database: 'not_configured',
    });
    return;
  }

  logger.warn('Readiness check failed: database unavailable', {
    reason: dbStatus.message,
  });

  sendError(res, 503, 'DATABASE_UNAVAILABLE', 'Database dependency is currently unavailable.', {
    database: 'down',
  });
}
