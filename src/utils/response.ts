import type { Response } from 'express';

export interface PaginationMeta {
  page: number;
  limit: number;
  total: number;
}

export interface ApiSuccessBody<T> {
  data: T;
  meta?: PaginationMeta | Record<string, unknown>;
}

export interface ApiErrorBody {
  error: {
    code: string;
    message: string;
    requestId?: string;
    details?: Record<string, unknown>;
  };
}

/**
 * Converts BigInt values (e.g. integer paisa money fields) to strings
 * before JSON serialization so Express never throws a BigInt TypeError.
 */
export function serializeForJson<T>(value: T): unknown {
  return JSON.parse(
    JSON.stringify(value, (_key, currentValue: unknown) =>
      typeof currentValue === 'bigint' ? currentValue.toString() : currentValue,
    ),
  );
}

export function sendSuccess<T>(
  res: Response,
  data: T,
  statusCode = 200,
  meta?: PaginationMeta | Record<string, unknown>,
): void {
  const payload: ApiSuccessBody<unknown> = {
    data: serializeForJson(data),
    ...(meta ? { meta: serializeForJson(meta) as Record<string, unknown> } : {}),
  };

  res.status(statusCode).json(payload);
}

export function sendError(
  res: Response,
  statusCode: number,
  code: string,
  message: string,
  details?: Record<string, unknown>,
): void {
  const requestId = typeof res.locals.requestId === 'string' ? res.locals.requestId : undefined;
  const payload: ApiErrorBody = {
    error: {
      code,
      message,
      ...(requestId ? { requestId } : {}),
      ...(details ? { details: serializeForJson(details) as Record<string, unknown> } : {}),
    },
  };

  res.status(statusCode).json(payload);
}
