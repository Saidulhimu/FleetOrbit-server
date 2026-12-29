import type { CookieOptions, Request, Response } from 'express';
import { env } from '../../config/env';
import { ACCESS_COOKIE_NAME, REFRESH_COOKIE_NAME } from '../../core/constants';
import { requireAuthUser, type AuthenticatedRequest } from '../../middleware/auth';
import { sendSuccess } from '../../utils/response';
import { issueSocketTicket } from '../../utils/socketTicket';
import {
  acceptStaffInvitation,
  changePassword,
  createStaffInvitation,
  loginUser,
  loginWithGoogle,
  logoutSession,
  registerCustomer,
  requestPasswordReset,
  resetPassword,
  rotateRefreshToken,
  type SessionTokens,
} from './auth.service';
import {
  acceptInvitationSchema,
  changePasswordSchema,
  createInvitationSchema,
  forgotPasswordSchema,
  googleLoginSchema,
  loginSchema,
  registerSchema,
  resetPasswordSchema,
} from './auth.validation';

const SESSION_HINT_COOKIE = 'fo_session';

function buildCookieOptions(expires: Date, httpOnly = true): CookieOptions {
  return {
    httpOnly,
    secure: env.NODE_ENV === 'production',
    sameSite: env.COOKIE_SAME_SITE,
    path: '/',
    expires,
  };
}

function setSessionCookies(res: Response, tokens: SessionTokens): void {
  res.cookie(ACCESS_COOKIE_NAME, tokens.accessToken, buildCookieOptions(tokens.accessExpiresAt));
  res.cookie(REFRESH_COOKIE_NAME, tokens.refreshToken, buildCookieOptions(tokens.refreshExpiresAt));
  // Non-sensitive boolean hint so public marketing pages skip redundant 401 auth checks for guests.
  res.cookie(SESSION_HINT_COOKIE, '1', buildCookieOptions(tokens.refreshExpiresAt, false));
}

function clearSessionCookies(res: Response): void {
  res.clearCookie(ACCESS_COOKIE_NAME, { path: '/' });
  res.clearCookie(REFRESH_COOKIE_NAME, { path: '/' });
  res.clearCookie(SESSION_HINT_COOKIE, { path: '/' });
}

export async function registerHandler(req: Request, res: Response): Promise<void> {
  const input = registerSchema.parse(req.body);
  const { user, tokens } = await registerCustomer(input);
  setSessionCookies(res, tokens);
  sendSuccess(res, { user }, 201);
}

export function authProvidersHandler(_req: Request, res: Response): void {
  sendSuccess(res, {
    googleEnabled: Boolean(env.GOOGLE_CLIENT_ID),
    googleClientId: env.GOOGLE_CLIENT_ID ?? null,
  });
}

export async function googleLoginHandler(req: Request, res: Response): Promise<void> {
  const input = googleLoginSchema.parse(req.body);
  const { user, tokens, isNewUser } = await loginWithGoogle(input.credential);
  setSessionCookies(res, tokens);
  sendSuccess(res, { user, isNewUser }, isNewUser ? 201 : 200);
}

export async function loginHandler(req: Request, res: Response): Promise<void> {
  const input = loginSchema.parse(req.body);
  const { user, tokens } = await loginUser(input);
  setSessionCookies(res, tokens);
  sendSuccess(res, { user });
}

export async function refreshHandler(req: Request, res: Response): Promise<void> {
  const refreshToken = (req.cookies as Record<string, string | undefined> | undefined)?.[
    REFRESH_COOKIE_NAME
  ];
  const { user, tokens } = await rotateRefreshToken(refreshToken ?? '');
  setSessionCookies(res, tokens);
  sendSuccess(res, { user });
}

export async function logoutHandler(req: Request, res: Response): Promise<void> {
  const refreshToken =
    (req.cookies as Record<string, string | undefined> | undefined)?.[REFRESH_COOKIE_NAME] ?? null;
  await logoutSession(refreshToken);
  clearSessionCookies(res);
  res.status(204).send();
}

export async function meHandler(req: AuthenticatedRequest, res: Response): Promise<void> {
  const actor = requireAuthUser(req);
  const refreshExpiresAt = new Date(Date.now() + env.REFRESH_TOKEN_TTL_DAYS * 24 * 60 * 60 * 1000);
  res.cookie(SESSION_HINT_COOKIE, '1', buildCookieOptions(refreshExpiresAt, false));
  sendSuccess(res, { user: actor });
}

export async function forgotPasswordHandler(req: Request, res: Response): Promise<void> {
  const input = forgotPasswordSchema.parse(req.body);
  const result = await requestPasswordReset(input.email);
  sendSuccess(res, {
    message: 'If an active account exists for this email, a reset link has been prepared.',
    ...(result.devToken ? { devToken: result.devToken } : {}),
  });
}

export async function resetPasswordHandler(req: Request, res: Response): Promise<void> {
  const input = resetPasswordSchema.parse(req.body);
  await resetPassword(input);
  sendSuccess(res, { message: 'Password has been reset successfully.' });
}

export async function changePasswordHandler(
  req: AuthenticatedRequest,
  res: Response,
): Promise<void> {
  const actor = requireAuthUser(req);
  const input = changePasswordSchema.parse(req.body);
  await changePassword({ userId: actor.id, ...input });
  clearSessionCookies(res);
  sendSuccess(res, { message: 'Password updated. Please sign in again.' });
}

export async function createInvitationHandler(
  req: AuthenticatedRequest,
  res: Response,
): Promise<void> {
  const actor = requireAuthUser(req);
  const input = createInvitationSchema.parse(req.body);
  const invitation = await createStaffInvitation({
    actorId: actor.id,
    ...input,
    requestId: typeof res.locals.requestId === 'string' ? res.locals.requestId : undefined,
  });
  sendSuccess(res, invitation, 201);
}

export async function acceptInvitationHandler(req: Request, res: Response): Promise<void> {
  const input = acceptInvitationSchema.parse(req.body);
  const { user, tokens } = await acceptStaffInvitation(input);
  setSessionCookies(res, tokens);
  sendSuccess(res, { user }, 201);
}

export function socketTicketHandler(req: AuthenticatedRequest, res: Response): void {
  const actor = requireAuthUser(req);
  const issued = issueSocketTicket({
    userId: actor.id,
    role: actor.role,
    driverProfileId: actor.driverProfileId,
  });
  sendSuccess(res, issued);
}
