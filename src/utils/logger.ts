type LogLevel = 'info' | 'warn' | 'error';

interface LogEntry {
  level: LogLevel;
  message: string;
  timestamp: string;
  context?: Record<string, unknown>;
}

const REDACTED_KEYS = new Set([
  'password',
  'passwordHash',
  'token',
  'accessToken',
  'refreshToken',
  'otp',
  'secret',
  'authorization',
  'cookie',
]);

function sanitizeContext(context: Record<string, unknown>): Record<string, unknown> {
  const sanitized: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(context)) {
    if (REDACTED_KEYS.has(key.toLowerCase())) {
      sanitized[key] = '[REDACTED]';
    } else if (typeof value === 'bigint') {
      sanitized[key] = value.toString();
    } else {
      sanitized[key] = value;
    }
  }

  return sanitized;
}

function writeLog(level: LogLevel, message: string, context?: Record<string, unknown>): void {
  const entry: LogEntry = {
    level,
    message,
    timestamp: new Date().toISOString(),
    ...(context ? { context: sanitizeContext(context) } : {}),
  };

  const line = JSON.stringify(entry);

  if (level === 'error') {
    process.stderr.write(`${line}\n`);
    return;
  }

  process.stdout.write(`${line}\n`);
}

export const logger = {
  info: (message: string, context?: Record<string, unknown>): void =>
    writeLog('info', message, context),
  warn: (message: string, context?: Record<string, unknown>): void =>
    writeLog('warn', message, context),
  error: (message: string, context?: Record<string, unknown>): void =>
    writeLog('error', message, context),
};
