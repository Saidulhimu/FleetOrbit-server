import { createServer } from 'node:http';
import { createApp } from './app';
import { disconnectDatabase } from './config/database';
import { env } from './config/env';
import { initSocketServer } from './sockets/socketServer';
import { logger } from './utils/logger';

const app = createApp();
const httpServer = createServer(app);
initSocketServer(httpServer);

httpServer.listen(env.PORT, () => {
  logger.info('Fleet Orbit API & Socket.IO server started', {
    port: env.PORT,
    environment: env.NODE_ENV,
    currency: env.DEFAULT_CURRENCY,
    webOrigin: env.WEB_ORIGIN,
    gpsSimulatorEnabled: env.GPS_SIMULATOR_ENABLED,
  });
});

async function shutdown(signal: string): Promise<void> {
  logger.info('Shutting down Fleet Orbit API server', { signal });

  httpServer.close(async (closeError) => {
    if (closeError) {
      logger.error('Error while closing HTTP server', { message: closeError.message });
    }

    try {
      await disconnectDatabase();
      process.exit(closeError ? 1 : 0);
    } catch (error) {
      logger.error('Error while disconnecting database', {
        message: error instanceof Error ? error.message : 'Unknown error',
      });
      process.exit(1);
    }
  });
}

process.on('SIGINT', () => {
  void shutdown('SIGINT');
});

process.on('SIGTERM', () => {
  void shutdown('SIGTERM');
});
