import { Prisma } from '@prisma/client';
import type { NextFunction, Request, Response } from 'express';
import { ZodError } from 'zod';
import { AppError } from '../utils/appError';
import { logger } from '../utils/logger';
import { sendError } from '../utils/response';

/**
 * Centralized error handler. Maps domain AppError, Zod validation errors, and
 * Prisma known request errors to stable HTTP codes without leaking internals.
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

  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    if (error.code === 'P2002') {
      sendError(
        res,
        409,
        'UNIQUE_CONSTRAINT_VIOLATION',
        'A record with this unique value already exists.',
      );
      return;
    }
    if (error.code === 'P2025') {
      sendError(res, 404, 'RECORD_NOT_FOUND', 'The requested record was not found.');
      return;
    }
    if (error.code === 'P2003') {
      sendError(res, 400, 'INVALID_REFERENCE', 'Referenced record does not exist.');
      return;
    }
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
