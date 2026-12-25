import type { NextFunction, Request, Response } from 'express';
import { ZodError } from 'zod';
import { AppError } from '../utils/appError';
import { logger } from '../utils/logger';
import { sendError } from '../utils/response';

/**
 * Centralized error handler. Maps domain AppError and Zod validation errors to
 * stable error codes without leaking stack traces, SQL, or secrets.
 */
export function errorHandlerMiddleware(
  error: unknown,
  req: Request,
  res: Response,
  _next: NextFunction,
): void {
  const requestId = typeof res.locals.requestId === 'string' ? res.locals.requestId : undefined;

  if (error instanceof AppError) {
    sendError(res, error.statusCode, error.code, error.message, error.details);
    return;
  }

  if (error instanceof ZodError) {
    sendError(res, 400, 'VALIDATION_ERROR', 'Request validation failed.', {
      issues: error.issues.map((issue) => ({
        path: issue.path.join('.'),
        message: issue.message,
      })),
    });
    return;
  }

  const message = error instanceof Error ? error.message : 'Unexpected server error';
  logger.error('Unhandled API error', {
    requestId,
    method: req.method,
    path: req.originalUrl,
    errorName: error instanceof Error ? error.name : 'UnknownError',
    message,
  });

  sendError(res, 500, 'INTERNAL_SERVER_ERROR', 'An unexpected error occurred.');
}
