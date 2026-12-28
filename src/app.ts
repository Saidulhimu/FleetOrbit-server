import cookieParser from 'cookie-parser';
import cors from 'cors';
import express, { type Express } from 'express';
import { rateLimit } from 'express-rate-limit';
import helmet from 'helmet';
import { env } from './config/env';
import { csrfOriginCheck } from './middleware/auth';
import { errorHandlerMiddleware } from './middleware/errorHandler';
import { notFoundMiddleware } from './middleware/notFound';
import { requestIdMiddleware } from './middleware/requestId';
import { aiRouter } from './modules/ai/ai.routes';
import { authRouter } from './modules/auth/auth.routes';
import { driversRouter } from './modules/drivers/drivers.routes';
import { healthRouter } from './modules/health/health.routes';
import { maintenanceRouter } from './modules/maintenance/maintenance.routes';
import { paymentsRouter } from './modules/payments/payments.routes';
import { invoicesRouter, podRouter } from './modules/pod/pod.routes';
import { reportsRouter } from './modules/reports/reports.routes';
import {
  pricingRouter,
  publicTrackRouter,
  shipmentsRouter,
} from './modules/shipments/shipments.routes';
import { contactRouter, supportRouter } from './modules/support/support.routes';
import { trackingRouter } from './modules/tracking/tracking.routes';
import { exceptionsRouter, tripsRouter } from './modules/trips/trips.routes';
import { auditLogsRouter, notificationsRouter, usersRouter } from './modules/users/users.routes';
import { vehiclesRouter } from './modules/vehicles/vehicles.routes';

/**
 * Builds the Express application without starting a listener so integration
 * tests can mount it cleanly with Supertest.
 */
export function createApp(): Express {
  const app = express();

  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.use(requestIdMiddleware);
  app.use(helmet());
  app.use(
    cors({
      origin: env.WEB_ORIGIN,
      credentials: true,
    }),
  );
  app.use(cookieParser());
  app.use(express.json({ limit: '1mb' }));
  app.use(express.urlencoded({ extended: true, limit: '1mb' }));
  app.use(csrfOriginCheck);
  app.use(
    '/api/v1',
    rateLimit({
      windowMs: 60 * 1000,
      max: 300,
      standardHeaders: true,
      legacyHeaders: false,
      message: { error: { code: 'RATE_LIMITED', message: 'Too many API requests.' } },
    }),
  );

  app.use('/api/v1', healthRouter);
  app.use('/api/v1/auth', authRouter);
  app.use('/api/v1/users', usersRouter);
  app.use('/api/v1/audit-logs', auditLogsRouter);
  app.use('/api/v1/notifications', notificationsRouter);
  app.use('/api/v1/vehicles', vehiclesRouter);
  app.use('/api/v1/drivers', driversRouter);
  app.use('/api/v1/maintenance', maintenanceRouter);
  app.use('/api/v1/pricing', pricingRouter);
  app.use('/api/v1/shipments', shipmentsRouter);
  app.use('/api/v1/track', publicTrackRouter);
  app.use('/api/v1/trips', tripsRouter);
  app.use('/api/v1/exceptions', exceptionsRouter);
  app.use('/api/v1', trackingRouter);
  app.use('/api/v1', podRouter);
  app.use('/api/v1/invoices', invoicesRouter);
  app.use('/api/v1/payments', paymentsRouter);
  app.use('/api/v1/reports', reportsRouter);
  app.use('/api/v1/ai', aiRouter);
  app.use('/api/v1/support', supportRouter);
  app.use('/api/v1/contact', contactRouter);

  app.use(notFoundMiddleware);
  app.use(errorHandlerMiddleware);

  return app;
}
