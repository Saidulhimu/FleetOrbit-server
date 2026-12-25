import type { Prisma, PrismaClient } from '@prisma/client';
import { serializeForJson } from './response';

type AuditClient = PrismaClient | Prisma.TransactionClient;

export interface AuditEntryInput {
  actorId: string;
  action: string;
  resourceType: string;
  resourceId: string;
  reason?: string;
  requestId?: string;
  metadata?: Record<string, unknown>;
}

/**
 * Persists an immutable audit trail entry for privileged actions, overrides,
 * staff provisioning, capacity changes, payment/refund events, and AI proposals.
 */
export async function recordAuditLog(client: AuditClient, input: AuditEntryInput): Promise<void> {
  await client.auditLog.create({
    data: {
      actorId: input.actorId,
      action: input.action,
      resourceType: input.resourceType,
      resourceId: input.resourceId,
      reason: input.reason ?? null,
      requestId: input.requestId ?? null,
      metadata: input.metadata
        ? (serializeForJson(input.metadata) as Prisma.InputJsonValue)
        : undefined,
    },
  });
}

export async function createNotification(
  client: AuditClient,
  input: {
    userId: string;
    type: string;
    title: string;
    body: string;
    resourceType?: string;
    resourceId?: string;
  },
): Promise<void> {
  await client.notification.create({
    data: {
      userId: input.userId,
      type: input.type,
      title: input.title,
      body: input.body,
      resourceType: input.resourceType ?? null,
      resourceId: input.resourceId ?? null,
    },
  });
}
