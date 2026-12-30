/**
 * Server-only, allowlisted multi-provider AI gateway.
 * - Fixed HTTPS endpoints (no client-supplied base URL, model, or key).
 * - Strict timeout (8s), redirect blocking, max_tokens=350 for low token cost.
 * - 429/402/401 NEVER retry across providers (respects provider quotas).
 * - Transient 5xx/network errors retry AT MOST ONCE on an explicit backup provider.
 */

export type AiProvider = 'openrouter' | 'groq' | 'nvidia' | 'gemini' | 'ollama';

interface ProviderConfig {
  provider: AiProvider;
  url: string;
  model: string;
  key?: string;
}

export interface GatewayChatResult {
  text: string;
  provider: AiProvider;
  model: string;
}

export type GatewayEnv = Partial<
  Record<
    | 'AI_AGENTS_ENABLED'
    | 'AI_PROVIDER'
    | 'AI_FALLBACK_PROVIDER'
    | 'OPENROUTER_API_KEY'
    | 'GROQ_API_KEY'
    | 'GROQ_MODEL'
    | 'NVIDIA_API_KEY'
    | 'NVIDIA_MODEL'
    | 'GEMINI_API_KEY'
    | 'GEMINI_MODEL'
    | 'OLLAMA_MODEL',
    string | boolean
  >
>;

const ALLOWED_PROVIDERS = new Set<string>(['openrouter', 'groq', 'nvidia', 'gemini', 'ollama']);
const MAX_DATA_CHARS = 12_000;
const MAX_RESPONSE_CHARS = 10_000;
const REQUEST_TIMEOUT_MS = 8_000;
const MAX_OUTPUT_TOKENS = 450;

function readString(value: string | boolean | undefined): string {
  return typeof value === 'string' ? value.trim() : '';
}

export function resolveProviderConfig(
  name: string,
  envMap: GatewayEnv = process.env,
): ProviderConfig | undefined {
  if (!ALLOWED_PROVIDERS.has(name)) return undefined;
  const provider = name as AiProvider;

  const configs: Record<AiProvider, Omit<ProviderConfig, 'provider'>> = {
    openrouter: {
      url: 'https://openrouter.ai/api/v1/chat/completions',
      model: 'openrouter/free',
      key: readString(envMap.OPENROUTER_API_KEY) || undefined,
    },
    groq: {
      url: 'https://api.groq.com/openai/v1/chat/completions',
      model: readString(envMap.GROQ_MODEL),
      key: readString(envMap.GROQ_API_KEY) || undefined,
    },
    nvidia: {
      url: 'https://integrate.api.nvidia.com/v1/chat/completions',
      model: readString(envMap.NVIDIA_MODEL),
      key: readString(envMap.NVIDIA_API_KEY) || undefined,
    },
    gemini: {
      url: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
      model: readString(envMap.GEMINI_MODEL) || 'gemini-3.5-flash-lite',
      key: readString(envMap.GEMINI_API_KEY) || undefined,
    },
    ollama: {
      url: 'http://127.0.0.1:11434/v1/chat/completions',
      model: readString(envMap.OLLAMA_MODEL),
    },
  };

  const selected = configs[provider];
  if (!selected.model) return undefined;
  if (provider !== 'ollama' && !selected.key) return undefined;
  if (provider === 'ollama' && /cloud/i.test(selected.model)) return undefined;

  return { provider, ...selected };
}

export class ProviderError extends Error {
  retryable: boolean;

  constructor(message: string, retryable = false) {
    super(message);
    this.name = 'ProviderError';
    this.retryable = retryable;
  }
}

async function callProvider(
  cfg: ProviderConfig,
  system: string,
  data: string,
  fetcher: typeof fetch,
): Promise<GatewayChatResult> {
  let response: Response;
  try {
    response = await fetcher(cfg.url, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: {
        'Content-Type': 'application/json',
        ...(cfg.key ? { Authorization: `Bearer ${cfg.key}` } : {}),
      },
      body: JSON.stringify({
        model: cfg.model,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: data },
        ],
        max_tokens: MAX_OUTPUT_TOKENS,
        temperature: 0.1,
        stream: false,
      }),
    });
  } catch {
    throw new ProviderError('AI provider temporarily unreachable.', true);
  }

  // Never retry quota (429), billing (402), or auth (401) across providers.
  if (!response.ok) {
    throw new ProviderError(
      `AI provider returned HTTP ${response.status}.`,
      response.status >= 500,
    );
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new ProviderError('AI provider returned invalid JSON payload.');
  }

  const record = payload as {
    model?: unknown;
    choices?: Array<{ message?: { content?: unknown } }>;
  };
  const content = record?.choices?.[0]?.message?.content;
  if (typeof content !== 'string' || !content.trim() || content.length > MAX_RESPONSE_CHARS) {
    throw new ProviderError('AI provider returned unusable text.');
  }

  return {
    text: content,
    provider: cfg.provider,
    model: typeof record.model === 'string' && record.model.trim() ? record.model : cfg.model,
  };
}

export async function completeWithGateway(
  system: string,
  data: string,
  envMap?: GatewayEnv,
  fetcher: typeof fetch = fetch,
): Promise<GatewayChatResult> {
  const source: GatewayEnv = envMap ?? process.env;
  const enabledFlag = source.AI_AGENTS_ENABLED;
  const isEnabled = enabledFlag === true || enabledFlag === 'true';
  if (!isEnabled || data.length > MAX_DATA_CHARS) {
    throw new ProviderError('AI agents are currently disabled or payload exceeded safe limits.');
  }

  const primaryName = readString(source.AI_PROVIDER) || 'gemini';
  const primary = resolveProviderConfig(primaryName, source);
  if (!primary) {
    throw new ProviderError('Primary AI provider is not configured.');
  }

  try {
    return await callProvider(primary, system, data, fetcher);
  } catch (error) {
    const backupName = readString(source.AI_FALLBACK_PROVIDER);
    const backup = backupName ? resolveProviderConfig(backupName, source) : undefined;
    if (
      !(error instanceof ProviderError) ||
      !error.retryable ||
      !backup ||
      backup.provider === primary.provider
    ) {
      throw error;
    }
    return callProvider(backup, system, data, fetcher);
  }
}
