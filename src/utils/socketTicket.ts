import type { Role } from '@prisma/client';
import { generateOpaqueToken } from '../core/crypto';

export interface SocketTicketRecord {
  userId: string;
  role: Role;
  driverProfileId: string | null;
  expiresAt: number;
}

const tickets = new Map<string, SocketTicketRecord>();
const TICKET_TTL_MS = 60_000;

/**
 * Issues a short-lived, single-use ticket for authenticating Socket.IO handshakes
 * without exposing session cookies across origins.
 * (Use Redis in multi-instance production deployments.)
 */
export function issueSocketTicket(record: Omit<SocketTicketRecord, 'expiresAt'>): {
  ticket: string;
  expiresAt: string;
} {
  const now = Date.now();
  for (const [key, value] of tickets.entries()) {
    if (value.expiresAt <= now) {
      tickets.delete(key);
    }
  }

  const ticket = generateOpaqueToken(24);
  const expiresAt = now + TICKET_TTL_MS;
  tickets.set(ticket, { ...record, expiresAt });

  return {
    ticket,
    expiresAt: new Date(expiresAt).toISOString(),
  };
}

export function consumeSocketTicket(ticket: string): SocketTicketRecord | null {
  const record = tickets.get(ticket);
  if (!record) {
    return null;
  }

  tickets.delete(ticket);

  if (record.expiresAt <= Date.now()) {
    return null;
  }

  return record;
}
