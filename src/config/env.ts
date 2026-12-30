import dotenv from 'dotenv';
import { z } from 'zod';

dotenv.config();

const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().int().min(1).max(65535).default(5000),
    WEB_ORIGIN: z.string().url().default('http://localhost:3000'),
    API_PUBLIC_URL: z.string().url().default('http://localhost:5000'),
    DEFAULT_CURRENCY: z.literal('BDT').default('BDT'),
    DATABASE_URL: z.string().min(1).optional(),
    DIRECT_URL: z.string().min(1).optional(),
    ACCESS_TOKEN_SECRET: z.string().min(16).default('dev_only_access_secret_replace_in_prod_32ch'),
    REFRESH_TOKEN_SECRET: z
      .string()
      .min(16)
      .default('dev_only_refresh_secret_replace_in_prod_32ch'),
    ACCESS_TOKEN_TTL_SECONDS: z.coerce.number().int().min(60).default(900),
    REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().min(1).default(7),
    COOKIE_SAME_SITE: z.enum(['lax', 'strict', 'none']).default('lax'),
    MAP_ROUTING_URL: z.string().url().default('https://router.project-osrm.org'),
    GPS_STALE_THRESHOLD_SECONDS: z.coerce.number().int().min(10).default(120),
    GPS_SIMULATOR_ENABLED: z
      .enum(['true', 'false'])
      .default('true')
      .transform((value) => value === 'true'),
    PAYMENT_PROVIDER: z.enum(['sslcommerz', 'sandbox_mock']).default('sslcommerz'),
    SSL_STORE_ID: z.string().optional(),
    SSL_STORE_PASSWORD: z.string().optional(),
    SSL_IS_LIVE: z
      .enum(['true', 'false'])
      .default('false')
      .transform((value) => value === 'true'),
    STORAGE_ENDPOINT: z.string().optional(),
    STORAGE_BUCKET: z.string().optional(),
    STORAGE_ACCESS_KEY: z.string().optional(),
    STORAGE_SECRET_KEY: z.string().optional(),
    GEMINI_API_KEY: z.string().optional(),
    GEMINI_MODEL: z.string().default('gemini-3.5-flash-lite'),
    AI_AGENTS_ENABLED: z
      .enum(['true', 'false'])
      .default('true')
      .transform((value) => value === 'true'),
    AI_PROVIDER: z
      .enum(['gemini', 'openrouter', 'groq', 'nvidia', 'ollama'])
      .default('gemini'),
    AI_FALLBACK_PROVIDER: z
      .enum(['', 'gemini', 'openrouter', 'groq', 'nvidia', 'ollama'])
      .default(''),
    OPENROUTER_API_KEY: z.string().optional(),
    GROQ_API_KEY: z.string().optional(),
    GROQ_MODEL: z.string().optional(),
    NVIDIA_API_KEY: z.string().optional(),
    NVIDIA_MODEL: z.string().optional(),
    OLLAMA_MODEL: z.string().optional(),
    AI_PER_USER_DAILY_LIMIT: z.coerce.number().int().min(1).max(200).default(8),
    AI_GLOBAL_DAILY_LIMIT: z.coerce.number().int().min(1).max(1000).default(40),
    GOOGLE_CLIENT_ID: z.string().trim().min(1).optional(),
    RESEND_API_KEY: z.string().trim().min(1).optional(),
    EMAIL_FROM: z.string().trim().min(3).default('Fleet Orbit <onboarding@resend.dev>'),
    POD_OTP_TTL_MINUTES: z.coerce.number().int().min(1).default(15),
    POD_OTP_MAX_ATTEMPTS: z.coerce.number().int().min(1).default(5),
  })
  .superRefine((data, ctx) => {
    if (data.NODE_ENV === 'production') {
      if (!data.DATABASE_URL) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['DATABASE_URL'],
          message: 'DATABASE_URL is required in production.',
        });
      }
      if (data.ACCESS_TOKEN_SECRET.startsWith('dev_only_')) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['ACCESS_TOKEN_SECRET'],
          message: 'ACCESS_TOKEN_SECRET must be set to a strong secret in production.',
        });
      }
      if (data.REFRESH_TOKEN_SECRET.startsWith('dev_only_')) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['REFRESH_TOKEN_SECRET'],
          message: 'REFRESH_TOKEN_SECRET must be set to a strong secret in production.',
        });
      }
    }
  });

export type EnvConfig = z.infer<typeof envSchema>;

export function parseEnv(raw: NodeJS.ProcessEnv): EnvConfig {
  const parsed = envSchema.safeParse(raw);

  if (!parsed.success) {
    const formatted = parsed.error.issues
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid environment configuration: ${formatted}`);
  }

  return parsed.data;
}

export const env = parseEnv(process.env);
