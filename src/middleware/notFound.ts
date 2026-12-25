import type { Request, Response } from 'express';
import { sendError } from '../utils/response';

export function notFoundMiddleware(req: Request, res: Response): void {
  sendError(res, 404, 'ROUTE_NOT_FOUND', `Route ${req.method} ${req.originalUrl} was not found.`);
}
