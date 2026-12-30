import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../../app';
import { evaluateLoad } from '../../core/capacity';
import { runBoundedAgent, type AgentEvidence } from './agent';
import { completeWithGateway, resolveProviderConfig, type GatewayEnv } from './gateway';
import {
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

    const res = await completeWithGateway('system', '{"facts":[]}', mockEnv, mockFetch as typeof fetch);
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
      [{ weightG: 250_000, volumeMl: 500_000 }, { weightG: 600_000, volumeMl: 1_000_000 }],
      { maxWeightG: 1_000_000, maxVolumeMl: 4_000_000 },
    );
    const vanB = evaluateLoad(
      [{ weightG: 500_000, volumeMl: 500_000 }, { weightG: 600_000, volumeMl: 1_000_000 }],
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
});
