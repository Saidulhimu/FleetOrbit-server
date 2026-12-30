import crypto from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import { env } from '../../config/env';
import { AppError } from '../../utils/appError';
import { recordAuditLog } from '../../utils/audit';
import type { AgentRunResult } from './agent';

/**
 * Zero-migration persistent quota & short-TTL user-scoped cache.
 * - Uses existing PostgreSQL `AuditLog` (`action = 'AI_AGENT_RUN'`) for per-user
 *   and global daily caps that survive server restarts.
 * - Stores ONLY safe non-PII metadata (never raw prompts, API keys, or addresses).
 * - In-memory cache is strictly scoped by `userId + agent + inputHash + dataVersion`.
 */

const CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_CACHE_ENTRIES = 250;

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

const agentCache = new Map<string, CacheEntry<unknown>>();

export function hashAgentInput(payload: unknown): string {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify(payload ?? {}))
    .digest('hex')
    .slice(0, 16);
}

export function buildAgentCacheKey(params: {
  userId: string;
  agent: string;
  inputHash: string;
  dataVersion: string;
}): string {
  return `${params.userId}:${params.agent}:${params.inputHash}:${params.dataVersion}`;
}

export function getCachedAgentResult<T>(key: string): T | null {
  const entry = agentCache.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    agentCache.delete(key);
    return null;
  }
  return entry.value as T;
}

export function setCachedAgentResult<T>(key: string, value: T): void {
  if (agentCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = agentCache.keys().next().value;
    if (oldestKey) agentCache.delete(oldestKey);
  }
  agentCache.set(key, { value, expiresAt: Date.now() + CACHE_TTL_MS });
}

export function clearAgentCache(): void {
  agentCache.clear();
}

function getUtcDayWindow(): { start: Date; secondsUntilReset: number } {
  const now = new Date();
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const nextMidnight = new Date(start.getTime() + 24 * 60 * 60 * 1000);
  const secondsUntilReset = Math.max(
    60,
    Math.ceil((nextMidnight.getTime() - now.getTime()) / 1000),
  );
  return { start, secondsUntilReset };
}

export async function assertPersistentAiQuota(
  prisma: PrismaClient,
  actorId: string,
  limits?: { perUser?: number; global?: number },
): Promise<{ userUsed: number; globalUsed: number; perUserLimit: number; globalLimit: number }> {
  const perUserLimit = limits?.perUser ?? env.AI_PER_USER_DAILY_LIMIT;
  const globalLimit = limits?.global ?? env.AI_GLOBAL_DAILY_LIMIT;
  const { start, secondsUntilReset } = getUtcDayWindow();

  const [userUsed, globalUsed] = await Promise.all([
    prisma.auditLog.count({
      where: {
        actorId,
        action: 'AI_AGENT_RUN',
        createdAt: { gte: start },
      },
    }),
    prisma.auditLog.count({
      where: {
        action: 'AI_AGENT_RUN',
        createdAt: { gte: start },
      },
    }),
  ]);

  if (userUsed >= perUserLimit) {
    throw new AppError({
      statusCode: 429,
      code: 'AI_USER_QUOTA_EXCEEDED',
      message: `Daily AI agent limit (${perUserLimit}/day) reached for your account. Resets at midnight UTC.`,
      details: { retryAfterSeconds: secondsUntilReset, perUserLimit, userUsed },
    });
  }

  if (globalUsed >= globalLimit) {
    throw new AppError({
      statusCode: 429,
      code: 'AI_GLOBAL_QUOTA_EXCEEDED',
      message: `Daily demo AI quota (${globalLimit}/day) reached. Resets at midnight UTC.`,
      details: { retryAfterSeconds: secondsUntilReset, globalLimit, globalUsed },
    });
  }

  return { userUsed, globalUsed, perUserLimit, globalLimit };
}

export async function recordAgentAuditRun(
  prisma: PrismaClient,
  params: {
    actorId: string;
    agent: string;
    inputHash: string;
    result: AgentRunResult;
    requestId?: string;
  },
): Promise<void> {
  await recordAuditLog(prisma, {
    actorId: params.actorId,
    action: 'AI_AGENT_RUN',
    resourceType: 'AiAgent',
    resourceId: params.agent,
    requestId: params.requestId,
    metadata: {
      agent: params.agent,
      mode: params.result.mode,
      provider: params.result.provider ?? null,
      model: params.result.model ?? null,
      inputHash: params.inputHash,
      durationMs: params.result.durationMs,
      evidenceCount: params.result.evidence.length,
    },
  });
}
