import type { Server as HttpServer } from 'node:http';
import { Role } from '@prisma/client';
import { Server } from 'socket.io';
import { env } from '../config/env';
import { logger } from '../utils/logger';
import { consumeSocketTicket } from '../utils/socketTicket';

let ioInstance: Server | null = null;

/**
 * Initializes Socket.IO authenticated via short-lived, single-use tickets.
 * Rooms are strictly assigned server-side based on verified role & user ID.
 */
export function initSocketServer(httpServer: HttpServer): Server {
  const io = new Server(httpServer, {
    cors: {
      origin: env.WEB_ORIGIN,
      credentials: true,
    },
  });

  io.use((socket, next) => {
    const rawTicket = socket.handshake.auth?.ticket;
    if (typeof rawTicket !== 'string' || rawTicket.length === 0) {
      next(new Error('SOCKET_TICKET_REQUIRED'));
      return;
    }

    const ticketRecord = consumeSocketTicket(rawTicket);
    if (!ticketRecord) {
      next(new Error('INVALID_OR_EXPIRED_SOCKET_TICKET'));
      return;
    }

    socket.data.userId = ticketRecord.userId;
    socket.data.role = ticketRecord.role;
    socket.data.driverProfileId = ticketRecord.driverProfileId;
    next();
  });

  io.on('connection', (socket) => {
    const userId = socket.data.userId as string;
    const role = socket.data.role as Role;

    void socket.join(`user:${userId}`);
    if (role === Role.ADMIN || role === Role.DISPATCHER || role === Role.FLEET_MANAGER) {
      void socket.join('ops:fleet');
    }

    logger.info('Socket connected', { socketId: socket.id, role });

    socket.on('disconnect', () => {
      logger.info('Socket disconnected', { socketId: socket.id });
    });
  });

  ioInstance = io;
  return io;
}

export function emitFleetLocation(payload: {
  tripId: string;
  tripCode: string;
  lat: number;
  lng: number;
  source: 'GPS' | 'SIMULATED';
  recordedAt: string;
}): void {
  if (!ioInstance) {
    return;
  }
  ioInstance.to('ops:fleet').emit('fleet:location', payload);
}

export function emitShipmentUpdate(customerId: string, payload: Record<string, unknown>): void {
  if (!ioInstance) {
    return;
  }
  ioInstance.to(`user:${customerId}`).emit('shipment:update', payload);
}
