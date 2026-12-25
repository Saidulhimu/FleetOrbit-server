import { Router } from 'express';
import { asyncHandler } from '../../utils/asyncHandler';
import { getHealth, getReadiness } from './health.controller';

export const healthRouter = Router();

healthRouter.get('/health', getHealth);
healthRouter.get('/ready', asyncHandler(getReadiness));
