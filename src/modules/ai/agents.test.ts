import { Role, type PrismaClient } from '@prisma/client';
import type { Request, Response } from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../../app';
import { evaluateLoad } from '../../core/capacity';
import { requireRole, type AuthenticatedRequest } from '../../middleware/auth';
import { runBoundedAgent, type AgentEvidence } from './agent';
import { completeWithGateway, resolveProviderConfig, type GatewayEnv } from './gateway';
import {
  assertPersistentAiQuota,
  buildAgentCacheKey,
  clearAgentCache,
  getCachedAgentResult,
  setCachedAgentResult,
} from './quota';
import { normalizeKgToGrams } from './tools/dispatchFit.tool';

const sampleEvidence: AgentEvidence[] = [
  { id: 'E1', text: 'ELIGIBLE Orbit Van 500: 250 kg remaining (50% wt, 40% vol).' },
  { id: 'E2', text: 'EXCLUDED Orbit Mini: overweight by 100 kg.' },
];

const validLiveReply = {
  provider: 'gemini' as const,
  model: 'mock-flash-lite',
  text: JSON.stringify({
    summary: 'Orbit Van 500 can carry the shipment safely within payload limits.',
    suggestions: [
      { text: 'Use Orbit Van 500 (250 kg remaining headroom).', evidenceIds: ['E1'] },
      { text: 'Skip Orbit Mini due to 100 kg overflow.', evidenceIds: ['E2'] },
    ],
  }),
};

describe('EJP-14 Bounded AI Agents', () => {
  it('accepts grounded live output citing only allowed evidence IDs', async () => {
    const res = await runBoundedAgent({
      task: 'Recommend best eligible vehicle.',
      read: async () => sampleEvidence,
      complete: async () => validLiveReply,
    });

    expect(res.mode).toBe('live');
    expect(res.provider).toBe('gemini');
    expect(res.model).toBe('mock-flash-lite');
    expect(res.output.suggestions[0]?.evidenceIds).toEqual(['E1']);
  });

  it('falls back gracefully on fabricated evidence IDs or malformed JSON', async () => {
    const badPayloads = [
      JSON.stringify({
        summary: 'Fake citation',
        suggestions: [{ text: 'Uses unknown fact', evidenceIds: ['E99'] }],
      }),
      'not valid json at all',
      '{"summary": 123}',
    ];

    for (const text of badPayloads) {
      const res = await runBoundedAgent({
        task: 'Summarize.',
        read: async () => sampleEvidence,
        complete: async () => ({ ...validLiveReply, text }),
      });

      expect(res.mode).toBe('fallback');
      expect(res.evidence.length).toBe(2);
    }
  });

  it('never calls external model when there are no matching records', async () => {
    let calls = 0;
    const res = await runBoundedAgent({
      task: 'Summarize.',
      read: async () => [],
      complete: async () => {
        calls += 1;
        return validLiveReply;
      },
    });

    expect(calls).toBe(0);
    expect(res.mode).toBe('fallback');
    expect(res.evidence).toEqual([]);
  });

  it('never retries across backup providers on 429 quota responses', async () => {
    let calls = 0;
    const mockFetch = async () => {
      calls += 1;
      return new Response('', { status: 429 });
    };

    const mockEnv: GatewayEnv = {
      AI_AGENTS_ENABLED: 'true',
      AI_PROVIDER: 'openrouter',
      OPENROUTER_API_KEY: 'fake-key-1',
      AI_FALLBACK_PROVIDER: 'groq',
      GROQ_API_KEY: 'fake-key-2',
      GROQ_MODEL: 'mock-model',
    };

    await expect(
      completeWithGateway('system', '{"facts":[]}', mockEnv, mockFetch as typeof fetch),
    ).rejects.toThrow(/429/);
    expect(calls).toBe(1);
  });

  it('retries once on explicit backup provider after transient 503 failure', async () => {
    let calls = 0;
    const mockFetch = async () => {
      calls += 1;
      if (calls === 1) return new Response('', { status: 503 });
      return Response.json({
        model: 'mock-groq',
        choices: [{ message: { content: '{"summary":"ok","suggestions":[]}' } }],
      });
    };

    const mockEnv: GatewayEnv = {
      AI_AGENTS_ENABLED: 'true',
      AI_PROVIDER: 'openrouter',
      OPENROUTER_API_KEY: 'fake-key-1',
      AI_FALLBACK_PROVIDER: 'groq',
      GROQ_API_KEY: 'fake-key-2',
      GROQ_MODEL: 'mock-groq',
    };

    const res = await completeWithGateway(
      'system',
      '{"facts":[]}',
      mockEnv,
      mockFetch as typeof fetch,
    );
    expect(calls).toBe(2);
    expect(res.provider).toBe('groq');
  });

  it('blocks external calls when AI_AGENTS_ENABLED is false and blocks cloud-tagged Ollama', async () => {
    await expect(
      completeWithGateway('system', '{}', {
        AI_AGENTS_ENABLED: 'false',
        AI_PROVIDER: 'gemini',
        GEMINI_API_KEY: 'fake-key',
      }),
    ).rejects.toThrow(/disabled/i);

    expect(
      resolveProviderConfig('ollama', { OLLAMA_MODEL: 'deepseek-cloud:latest' }),
    ).toBeUndefined();
  });

  it('normalizes kg/tonne precisely and rejects overloaded vehicles deterministically', () => {
    expect(normalizeKgToGrams(600)).toBe(600_000);
    expect(normalizeKgToGrams(1.25 * 1000)).toBe(1_250_000);

    // Example from team spec: 600 kg shipment vs Van A (1000kg cap, 250kg booked) & Van B (500kg rem)
    const vanA = evaluateLoad(
      [
        { weightG: 250_000, volumeMl: 500_000 },
        { weightG: 600_000, volumeMl: 1_000_000 },
      ],
      { maxWeightG: 1_000_000, maxVolumeMl: 4_000_000 },
    );
    const vanB = evaluateLoad(
      [
        { weightG: 500_000, volumeMl: 500_000 },
        { weightG: 600_000, volumeMl: 1_000_000 },
      ],
      { maxWeightG: 1_000_000, maxVolumeMl: 4_000_000 },
    );

    expect(vanA.fits).toBe(true);
    expect(vanB.fits).toBe(false);
    expect(vanB.overflowWeightG).toBe(100_000);
  });

  it('isolates cached results per user and data version', () => {
    clearAgentCache();
    const keyUserA = buildAgentCacheKey({
      userId: 'user-a',
      agent: 'dispatch-fit',
      inputHash: 'abc',
      dataVersion: 'v1',
    });
    const keyUserB = buildAgentCacheKey({
      userId: 'user-b',
      agent: 'dispatch-fit',
      inputHash: 'abc',
      dataVersion: 'v1',
    });
    const keyNewVersion = buildAgentCacheKey({
      userId: 'user-a',
      agent: 'dispatch-fit',
      inputHash: 'abc',
      dataVersion: 'v2',
    });

    setCachedAgentResult(keyUserA, { ok: true });
    expect(getCachedAgentResult(keyUserA)).toEqual({ ok: true });
    expect(getCachedAgentResult(keyUserB)).toBeNull();
    expect(getCachedAgentResult(keyNewVersion)).toBeNull();
  });

  it('rejects unauthenticated requests to all EJP-14 agent endpoints with 401', async () => {
    const app = createApp();
    const responses = await Promise.all([
      request(app).post('/api/v1/ai/agents/dispatch-fit').send({}),
      request(app).post('/api/v1/ai/agents/maintenance-brief').send({}),
      request(app).post('/api/v1/ai/agents/delivery-status').send({ shipmentId: 'abc' }),
    ]);

    for (const res of responses) {
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('UNAUTHENTICATED');
    }
  });

  it('sends only sanitized modelText (no names, plates, or phones) to external AI providers', async () => {
    let sentPayload = '';
    const sensitiveEvidence: AgentEvidence[] = [
      {
        id: 'E1',
        text: 'ELIGIBLE Orbit Van 500 (DHAKA-METRO-DA-14-8820): free driver Kamrul Hasan (+8801700000000).',
        modelText: 'ELIGIBLE Vehicle-1: 250 kg remaining; free driver Driver-1 (HEAVY).',
      },
    ];

    const res = await runBoundedAgent({
      task: 'Recommend best match.',
      read: async () => sensitiveEvidence,
      complete: async (_system, data) => {
        sentPayload = data;
        return {
          provider: 'gemini',
          model: 'mock-flash',
          text: '{"summary":"Vehicle-1 fits.","suggestions":[{"text":"Pick Vehicle-1.","evidenceIds":["E1"]}]}',
        };
      },
    });

    expect(res.mode).toBe('live');
    expect(sentPayload).toContain('Vehicle-1');
    expect(sentPayload).toContain('Driver-1');
    expect(sentPayload).not.toContain('Kamrul Hasan');
    expect(sentPayload).not.toContain('DHAKA-METRO-DA-14-8820');
    expect(sentPayload).not.toContain('8801700000000');
    // UI evidence still retains full authorized display text, without exposing modelText
    expect(res.evidence[0]?.text).toContain('Orbit Van 500');
    expect(res.evidence[0]?.modelText).toBeUndefined();
  });

  it('returns clear "AI unavailable — verified data" fallback label on provider failure', async () => {
    const res = await runBoundedAgent({
      task: 'Summarize.',
      read: async () => sampleEvidence,
      complete: async () => {
        throw new Error('timeout');
      },
    });

    expect(res.mode).toBe('fallback');
    expect(res.output.summary).toContain('AI unavailable — verified data');
  });

  it('enforces strict role authorization guards for every agent scope (403)', () => {
    const checkRole = (allowed: Role[], actorRole: Role): number => {
      const middleware = requireRole(...allowed);
      const req = {
        user: { id: 'u-1', role: actorRole },
      } as unknown as AuthenticatedRequest & Request;
      let capturedStatus = 200;
      middleware(req, {} as Response, (err?: unknown) => {
        if (err && typeof err === 'object' && 'statusCode' in err) {
          capturedStatus = Number((err as { statusCode: number }).statusCode);
        }
      });
      return capturedStatus;
    };

    // dispatch-fit allows ADMIN & DISPATCHER only
    expect(checkRole([Role.ADMIN, Role.DISPATCHER], Role.DISPATCHER)).toBe(200);
    expect(checkRole([Role.ADMIN, Role.DISPATCHER], Role.ADMIN)).toBe(200);
    expect(checkRole([Role.ADMIN, Role.DISPATCHER], Role.CUSTOMER)).toBe(403);
    expect(checkRole([Role.ADMIN, Role.DISPATCHER], Role.DRIVER)).toBe(403);

    // maintenance-brief allows ADMIN & FLEET_MANAGER only
    expect(checkRole([Role.ADMIN, Role.FLEET_MANAGER], Role.FLEET_MANAGER)).toBe(200);
    expect(checkRole([Role.ADMIN, Role.FLEET_MANAGER], Role.DISPATCHER)).toBe(403);
    expect(checkRole([Role.ADMIN, Role.FLEET_MANAGER], Role.DRIVER)).toBe(403);
    expect(checkRole([Role.ADMIN, Role.FLEET_MANAGER], Role.CUSTOMER)).toBe(403);

    // delivery-status allows CUSTOMER only
    expect(checkRole([Role.CUSTOMER], Role.CUSTOMER)).toBe(200);
    expect(checkRole([Role.CUSTOMER], Role.DRIVER)).toBe(403);
  });

  it('blocks requests with 429 once per-user or global daily quota is exhausted', async () => {
    const userLimitPrisma = {
      auditLog: {
        count: async (args: { where?: { actorId?: string } }) => (args.where?.actorId ? 8 : 10),
      },
    } as unknown as PrismaClient;

    await expect(
      assertPersistentAiQuota(userLimitPrisma, 'user-1', { perUser: 8, global: 40 }),
    ).rejects.toThrow(/Daily AI agent limit/i);

    const globalLimitPrisma = {
      auditLog: {
        count: async (args: { where?: { actorId?: string } }) => (args.where?.actorId ? 1 : 40),
      },
    } as unknown as PrismaClient;

    await expect(
      assertPersistentAiQuota(globalLimitPrisma, 'user-1', { perUser: 8, global: 40 }),
    ).rejects.toThrow(/Daily demo AI quota/i);
  });
});
