import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { aiRouter } from '../modules/ai/ai.routes';
import { agentsRouter } from '../modules/ai/agents.routes';
import { authRouter } from '../modules/auth/auth.routes';
import { driversRouter } from '../modules/drivers/drivers.routes';
import { healthRouter } from '../modules/health/health.routes';
import { maintenanceRouter } from '../modules/maintenance/maintenance.routes';
import { paymentsRouter } from '../modules/payments/payments.routes';
import { invoicesRouter, podRouter } from '../modules/pod/pod.routes';
import { reportsRouter } from '../modules/reports/reports.routes';
import {
  pricingRouter,
  publicTrackRouter,
  shipmentsRouter,
} from '../modules/shipments/shipments.routes';
import { contactRouter, supportRouter } from '../modules/support/support.routes';
import { trackingRouter } from '../modules/tracking/tracking.routes';
import { exceptionsRouter, tripsRouter } from '../modules/trips/trips.routes';
import { auditLogsRouter, notificationsRouter, usersRouter } from '../modules/users/users.routes';
import { vehiclesRouter } from '../modules/vehicles/vehicles.routes';

const apiRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 300,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: { code: 'RATE_LIMITED', message: 'Too many API requests.' } },
});

/**
 * Version 1 API router.
 * Keeps `src/app.ts` focused strictly on transport/security middleware so new
 * modules or API versions (e.g., `/api/v2`) can mount cleanly without bloat.
 */
export const apiV1Router = Router();

apiV1Router.use(apiRateLimiter);

// System health & readiness
apiV1Router.use(healthRouter);

// Auth & identity
apiV1Router.use('/auth', authRouter);
apiV1Router.use('/users', usersRouter);
apiV1Router.use('/audit-logs', auditLogsRouter);
apiV1Router.use('/notifications', notificationsRouter);

// Fleet assets, compliance & maintenance
apiV1Router.use('/vehicles', vehiclesRouter);
apiV1Router.use('/drivers', driversRouter);
apiV1Router.use('/maintenance', maintenanceRouter);

// Commercial booking, pricing & public tracking
apiV1Router.use('/pricing', pricingRouter);
apiV1Router.use('/shipments', shipmentsRouter);
apiV1Router.use('/track', publicTrackRouter);

// Dispatch, trips & operational exceptions
apiV1Router.use('/trips', tripsRouter);
apiV1Router.use('/exceptions', exceptionsRouter);

// Telemetry, proof of delivery & invoices
apiV1Router.use(trackingRouter);
apiV1Router.use(podRouter);
apiV1Router.use('/invoices', invoicesRouter);

// Payments, reporting, AI & support
apiV1Router.use('/payments', paymentsRouter);
apiV1Router.use('/reports', reportsRouter);
apiV1Router.use('/ai', aiRouter);
apiV1Router.use('/ai/agents', agentsRouter);
apiV1Router.use('/support', supportRouter);
apiV1Router.use('/contact', contactRouter);
