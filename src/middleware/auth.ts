import type { Role } from '@prisma/client';
import type { NextFunction, Request, Response } from 'express';
import { getPrismaClient } from '../config/database';
import { env } from '../config/env';
import { ACCESS_COOKIE_NAME } from '../core/constants';
import { verifyToken } from '../core/crypto';
import { AppError } from '../utils/appError';

export interface AuthUser {
  id: string;
  email: string;
  name: string;
  phone: string | null;
  role: Role;
  isActive: boolean;
  mustChangePassword: boolean;
  driverProfileId: string | null;
  createdAt: Date;
}

export interface AuthenticatedRequest extends Request {
  user?: AuthUser;
}

export function extractAccessToken(req: Request): string | null {
  const cookieToken = (req.cookies as Record<string, string | undefined> | undefined)?.[
    ACCESS_COOKIE_NAME
  ];
  if (cookieToken && cookieToken.length > 0) {
    return cookieToken;
  }

  const header = req.header('authorization');
  if (header && header.toLowerCase().startsWith('bearer ')) {
    const token = header.slice(7).trim();
    return token.length > 0 ? token : null;
  }

  return null;
}

export async function requireAuth(
  req: AuthenticatedRequest,
  _res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const token = extractAccessToken(req);
    if (!token) {
      throw new AppError({
        statusCode: 401,
        code: 'UNAUTHENTICATED',
        message: 'Authentication required.',
      });
    }

    const payload = verifyToken(token, env.ACCESS_TOKEN_SECRET);
    if (!payload || payload.type !== 'access') {
      throw new AppError({
        statusCode: 401,
        code: 'INVALID_ACCESS_TOKEN',
        message: 'Session expired or invalid. Please sign in again.',
      });
    }

    const prisma = getPrismaClient();
    if (!prisma) {
      throw new AppError({
        statusCode: 503,
        code: 'DATABASE_NOT_CONFIGURED',
        message: 'Database is not configured yet.',
      });
    }

    const user = await prisma.user.findUnique({
      where: { id: payload.sub },
      select: {
        id: true,
        email: true,
        name: true,
        phone: true,
        role: true,
        isActive: true,
        mustChangePassword: true,
        createdAt: true,
        driverProfile: { select: { id: true } },
      },
    });

    if (!user || !user.isActive) {
      throw new AppError({
        statusCode: 403,
        code: 'ACCOUNT_INACTIVE',
        message: 'Your account is suspended or inactive.',
      });
    }

    req.user = {
      id: user.id,
      email: user.email,
      name: user.name,
      phone: user.phone,
      role: user.role,
      isActive: user.isActive,
      mustChangePassword: user.mustChangePassword,
      driverProfileId: user.driverProfile?.id ?? null,
      createdAt: user.createdAt,
    };

    next();
  } catch (error) {
    next(error);
  }
}

export function requireRole(...allowedRoles: Role[]) {
  return (req: AuthenticatedRequest, _res: Response, next: NextFunction): void => {
    if (!req.user) {
      next(
        new AppError({
          statusCode: 401,
          code: 'UNAUTHENTICATED',
          message: 'Authentication required.',
        }),
      );
      return;
    }

    if (!allowedRoles.includes(req.user.role)) {
      next(
        new AppError({
          statusCode: 403,
          code: 'FORBIDDEN',
          message: 'You do not have permission to perform this action.',
        }),
      );
      return;
    }

    next();
  };
}

export function requireAuthUser(req: AuthenticatedRequest): AuthUser {
  if (!req.user) {
    throw new AppError({
      statusCode: 401,
      code: 'UNAUTHENTICATED',
      message: 'Authentication required.',
    });
  }
  return req.user;
}

/**
 * Validates Origin/Referer on unsafe cookie-authenticated requests as CSRF defence-in-depth.
 */
export function csrfOriginCheck(req: Request, _res: Response, next: NextFunction): void {
  const safeMethods = new Set(['GET', 'HEAD', 'OPTIONS']);
  if (safeMethods.has(req.method)) {
    next();
    return;
  }

  const origin = req.header('origin');
  if (!origin) {
    next();
    return;
  }

  const allowedOrigin = new URL(env.WEB_ORIGIN).origin;
  try {
    if (new URL(origin).origin !== allowedOrigin) {
      next(
        new AppError({
          statusCode: 403,
          code: 'INVALID_ORIGIN',
          message: 'Cross-origin request blocked.',
        }),
      );
      return;
    }
  } catch {
    next(
      new AppError({
        statusCode: 403,
        code: 'INVALID_ORIGIN',
        message: 'Malformed request origin.',
      }),
    );
    return;
  }

  next();
}
