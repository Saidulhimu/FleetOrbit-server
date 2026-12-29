import { Role } from '@prisma/client';
import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { requireAuth, requireRole } from '../../middleware/auth';
import { asyncHandler } from '../../utils/asyncHandler';
import {
  acceptInvitationHandler,
  authProvidersHandler,
  changePasswordHandler,
  createInvitationHandler,
  forgotPasswordHandler,
  googleLoginHandler,
  loginHandler,
  logoutHandler,
  meHandler,
  refreshHandler,
  registerHandler,
  resetPasswordHandler,
  socketTicketHandler,
} from './auth.controller';

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    error: {
      code: 'RATE_LIMITED',
      message: 'Too many authentication attempts. Please try again later.',
    },
  },
});

export const authRouter = Router();

authRouter.get('/providers', authProvidersHandler);
authRouter.post('/register', authLimiter, asyncHandler(registerHandler));
authRouter.post('/login', authLimiter, asyncHandler(loginHandler));
authRouter.post('/google', authLimiter, asyncHandler(googleLoginHandler));
authRouter.post('/refresh', asyncHandler(refreshHandler));
authRouter.post('/logout', asyncHandler(logoutHandler));
authRouter.post('/forgot-password', authLimiter, asyncHandler(forgotPasswordHandler));
authRouter.post('/reset-password', authLimiter, asyncHandler(resetPasswordHandler));
authRouter.post('/invitations/accept', authLimiter, asyncHandler(acceptInvitationHandler));

authRouter.get('/me', requireAuth, asyncHandler(meHandler));
authRouter.post('/change-password', requireAuth, asyncHandler(changePasswordHandler));
authRouter.get('/socket-ticket', requireAuth, socketTicketHandler);
authRouter.post(
  '/invitations',
  requireAuth,
  requireRole(Role.ADMIN),
  asyncHandler(createInvitationHandler),
);
