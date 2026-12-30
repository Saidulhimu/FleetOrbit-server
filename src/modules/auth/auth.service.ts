import { Role } from '@prisma/client';
import { OAuth2Client } from 'google-auth-library';
import { requireDb } from '../../config/database';
import { env } from '../../config/env';
import {
  generateOpaqueToken,
  hashPassword,
  sha256Hex,
  signToken,
  verifyPassword,
  verifyToken,
} from '../../core/crypto';
import { createNotification, recordAuditLog } from '../../utils/audit';
import { AppError } from '../../utils/appError';
import { sendPasswordResetEmail, sendStaffInvitationEmail } from '../../utils/email';

let googleClient: OAuth2Client | null = null;

function getGoogleClient(): OAuth2Client {
  if (!env.GOOGLE_CLIENT_ID) {
    throw new AppError({
      statusCode: 503,
      code: 'GOOGLE_AUTH_NOT_CONFIGURED',
      message: 'Google Sign-In is not configured on this server yet.',
    });
  }
  if (!googleClient) {
    googleClient = new OAuth2Client(env.GOOGLE_CLIENT_ID);
  }
  return googleClient;
}

export interface SessionTokens {
  accessToken: string;
  refreshToken: string;
  accessExpiresAt: Date;
  refreshExpiresAt: Date;
}

export interface PublicUserDto {
  id: string;
  name: string;
  email: string;
  phone: string | null;
  role: Role;
  isActive: boolean;
  mustChangePassword: boolean;
  driverProfileId: string | null;
  createdAt: Date;
}

const publicUserSelect = {
  id: true,
  name: true,
  email: true,
  phone: true,
  role: true,
  isActive: true,
  mustChangePassword: true,
  createdAt: true,
  driverProfile: { select: { id: true } },
} as const;

function mapPublicUser(row: {
  id: string;
  name: string;
  email: string;
  phone: string | null;
  role: Role;
  isActive: boolean;
  mustChangePassword: boolean;
  createdAt: Date;
  driverProfile: { id: string } | null;
}): PublicUserDto {
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    phone: row.phone,
    role: row.role,
    isActive: row.isActive,
    mustChangePassword: row.mustChangePassword,
    driverProfileId: row.driverProfile?.id ?? null,
    createdAt: row.createdAt,
  };
}

async function createSessionTokens(
  userId: string,
  role: Role,
  familyId?: string,
  rotatedFromId?: string,
): Promise<SessionTokens> {
  const prisma = requireDb();
  const refreshTtlSeconds = env.REFRESH_TOKEN_TTL_DAYS * 24 * 60 * 60;
  const activeFamily = familyId ?? generateOpaqueToken(16);

  const access = signToken(
    { sub: userId, role, type: 'access' },
    env.ACCESS_TOKEN_SECRET,
    env.ACCESS_TOKEN_TTL_SECONDS,
  );
  const refresh = signToken(
    { sub: userId, role, type: 'refresh', fam: activeFamily },
    env.REFRESH_TOKEN_SECRET,
    refreshTtlSeconds,
  );

  await prisma.refreshToken.create({
    data: {
      userId,
      tokenHash: sha256Hex(refresh.token),
      familyId: activeFamily,
      expiresAt: refresh.expiresAt,
      rotatedFromId: rotatedFromId ?? null,
    },
  });

  return {
    accessToken: access.token,
    refreshToken: refresh.token,
    accessExpiresAt: access.expiresAt,
    refreshExpiresAt: refresh.expiresAt,
  };
}

/**
 * Public registration creates CUSTOMER accounts only (FR-AUTH-03).
 */
export async function registerCustomer(input: {
  name: string;
  email: string;
  password: string;
  phone?: string;
}): Promise<{ user: PublicUserDto; tokens: SessionTokens }> {
  const prisma = requireDb();

  const existing = await prisma.user.findUnique({ where: { email: input.email } });
  if (existing) {
    throw new AppError({
      statusCode: 409,
      code: 'EMAIL_ALREADY_EXISTS',
      message: 'An account with this email already exists.',
    });
  }

  const passwordHash = await hashPassword(input.password);
  const created = await prisma.user.create({
    data: {
      name: input.name,
      email: input.email,
      passwordHash,
      phone: input.phone ?? null,
      role: Role.CUSTOMER,
      isActive: true,
    },
    select: publicUserSelect,
  });

  const tokens = await createSessionTokens(created.id, created.role);
  return { user: mapPublicUser(created), tokens };
}

export async function loginUser(input: {
  email: string;
  password: string;
}): Promise<{ user: PublicUserDto; tokens: SessionTokens }> {
  const prisma = requireDb();

  const user = await prisma.user.findUnique({
    where: { email: input.email },
    select: { ...publicUserSelect, passwordHash: true },
  });

  if (!user) {
    throw new AppError({
      statusCode: 401,
      code: 'INVALID_CREDENTIALS',
      message: 'Invalid email or password.',
    });
  }

  const valid = await verifyPassword(input.password, user.passwordHash);
  if (!valid) {
    throw new AppError({
      statusCode: 401,
      code: 'INVALID_CREDENTIALS',
      message: 'Invalid email or password.',
    });
  }

  if (!user.isActive) {
    throw new AppError({
      statusCode: 403,
      code: 'ACCOUNT_INACTIVE',
      message: 'Your account is suspended or inactive.',
    });
  }

  const tokens = await createSessionTokens(user.id, user.role);
  return { user: mapPublicUser(user), tokens };
}

/**
 * Rotates refresh token with reuse detection: reusing a revoked token revokes
 * the entire token family to protect against session hijacking (FR-AUTH-11).
 */
export async function rotateRefreshToken(refreshToken: string): Promise<{
  user: PublicUserDto;
  tokens: SessionTokens;
}> {
  const prisma = requireDb();
  const payload = verifyToken(refreshToken, env.REFRESH_TOKEN_SECRET);

  if (!payload || payload.type !== 'refresh') {
    throw new AppError({
      statusCode: 401,
      code: 'INVALID_REFRESH_TOKEN',
      message: 'Session expired. Please sign in again.',
    });
  }

  const tokenHash = sha256Hex(refreshToken);
  const stored = await prisma.refreshToken.findUnique({
    where: { tokenHash },
    include: { user: { select: publicUserSelect } },
  });

  if (!stored) {
    throw new AppError({
      statusCode: 401,
      code: 'INVALID_REFRESH_TOKEN',
      message: 'Session not found. Please sign in again.',
    });
  }

  if (stored.revokedAt) {
    await prisma.refreshToken.updateMany({
      where: { familyId: stored.familyId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    throw new AppError({
      statusCode: 401,
      code: 'REFRESH_TOKEN_REUSED',
      message: 'Session compromised and revoked. Please sign in again.',
    });
  }

  if (stored.expiresAt <= new Date() || !stored.user.isActive) {
    throw new AppError({
      statusCode: 401,
      code: 'SESSION_EXPIRED',
      message: 'Session expired or account inactive.',
    });
  }

  const rotated = await prisma.$transaction(async (tx) => {
    const claimed = await tx.refreshToken.updateMany({
      where: { id: stored.id, revokedAt: null },
      data: { revokedAt: new Date(), lastUsedAt: new Date() },
    });
    if (claimed.count === 0) {
      await tx.refreshToken.updateMany({
        where: { familyId: stored.familyId, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      throw new AppError({
        statusCode: 401,
        code: 'REFRESH_TOKEN_REUSED',
        message: 'Session compromised and revoked. Please sign in again.',
      });
    }
    return true;
  });
  void rotated;

  const tokens = await createSessionTokens(
    stored.user.id,
    stored.user.role,
    stored.familyId,
    stored.id,
  );
  return { user: mapPublicUser(stored.user), tokens };
}

export async function logoutSession(refreshToken: string | null): Promise<void> {
  if (!refreshToken) {
    return;
  }
  const prisma = requireDb();
  await prisma.refreshToken.updateMany({
    where: { tokenHash: sha256Hex(refreshToken), revokedAt: null },
    data: { revokedAt: new Date() },
  });
}

export async function getCurrentUserProfile(userId: string): Promise<PublicUserDto> {
  const prisma = requireDb();
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: publicUserSelect,
  });

  if (!user) {
    throw new AppError({ statusCode: 404, code: 'USER_NOT_FOUND', message: 'User not found.' });
  }

  return mapPublicUser(user);
}

export async function requestPasswordReset(email: string): Promise<{ devToken?: string }> {
  const prisma = requireDb();
  const user = await prisma.user.findUnique({ where: { email } });

  // Avoid account enumeration: always return success even when email does not exist.
  if (!user || !user.isActive) {
    return {};
  }

  const rawToken = generateOpaqueToken(32);
  await prisma.passwordResetToken.create({
    data: {
      userId: user.id,
      tokenHash: sha256Hex(rawToken),
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    },
  });

  const resetUrl = `${env.WEB_ORIGIN.replace(/\/$/, '')}/reset-password?token=${encodeURIComponent(rawToken)}`;
  await sendPasswordResetEmail({
    to: user.email,
    name: user.name,
    resetUrl,
  });

  return env.NODE_ENV !== 'production' ? { devToken: rawToken } : {};
}

/**
 * Verifies a Google ID token server-side.
 * - Existing accounts sign in keeping their EXACT assigned role (never downgraded/escalated).
 * - Suspended accounts remain blocked.
 * - Brand-new emails can ONLY create CUSTOMER accounts (staff remain Admin-invite only).
 */
export async function loginWithGoogle(credential: string): Promise<{
  user: PublicUserDto;
  tokens: SessionTokens;
  isNewUser: boolean;
}> {
  const client = getGoogleClient();
  let ticketPayload:
    | {
        email?: string;
        email_verified?: boolean;
        name?: string;
      }
    | undefined;

  try {
    const ticket = await client.verifyIdToken({
      idToken: credential,
      audience: env.GOOGLE_CLIENT_ID,
    });
    ticketPayload = ticket.getPayload();
  } catch {
    throw new AppError({
      statusCode: 401,
      code: 'INVALID_GOOGLE_CREDENTIAL',
      message: 'Google sign-in token could not be verified. Please try again.',
    });
  }

  const rawEmail = ticketPayload?.email?.trim().toLowerCase();
  if (!rawEmail || ticketPayload?.email_verified !== true) {
    throw new AppError({
      statusCode: 401,
      code: 'GOOGLE_EMAIL_NOT_VERIFIED',
      message: 'A verified Google email address is required to sign in.',
    });
  }

  const prisma = requireDb();
  const existing = await prisma.user.findUnique({
    where: { email: rawEmail },
    select: publicUserSelect,
  });

  if (existing) {
    if (!existing.isActive) {
      throw new AppError({
        statusCode: 403,
        code: 'ACCOUNT_INACTIVE',
        message: 'Your account is suspended or inactive.',
      });
    }
    const tokens = await createSessionTokens(existing.id, existing.role);
    return { user: mapPublicUser(existing), tokens, isNewUser: false };
  }

  // Create CUSTOMER only for new public Google sign-ups.
  const displayName =
    ticketPayload?.name?.trim().slice(0, 100) || rawEmail.split('@')[0] || 'Customer';
  const unusablePassword = await hashPassword(generateOpaqueToken(48));

  const created = await prisma.$transaction(async (tx) => {
    const user = await tx.user.create({
      data: {
        name: displayName,
        email: rawEmail,
        passwordHash: unusablePassword,
        role: Role.CUSTOMER,
        isActive: true,
        mustChangePassword: false,
      },
      select: publicUserSelect,
    });

    await recordAuditLog(tx, {
      actorId: user.id,
      action: 'GOOGLE_CUSTOMER_REGISTERED',
      resourceType: 'User',
      resourceId: user.id,
      metadata: { provider: 'google', role: Role.CUSTOMER },
    });

    return user;
  });

  const tokens = await createSessionTokens(created.id, created.role);
  return { user: mapPublicUser(created), tokens, isNewUser: true };
}

export async function resetPassword(input: { token: string; password: string }): Promise<void> {
  const prisma = requireDb();
  const record = await prisma.passwordResetToken.findUnique({
    where: { tokenHash: sha256Hex(input.token) },
  });

  if (!record || record.usedAt || record.expiresAt <= new Date()) {
    throw new AppError({
      statusCode: 400,
      code: 'INVALID_RESET_TOKEN',
      message: 'Reset link is invalid or has expired.',
    });
  }

  const passwordHash = await hashPassword(input.password);
  await prisma.$transaction(async (tx) => {
    const claimed = await tx.passwordResetToken.updateMany({
      where: { id: record.id, usedAt: null, expiresAt: { gt: new Date() } },
      data: { usedAt: new Date() },
    });
    if (claimed.count === 0) {
      throw new AppError({
        statusCode: 400,
        code: 'INVALID_RESET_TOKEN',
        message: 'Reset link is invalid or has expired.',
      });
    }
    await tx.user.update({
      where: { id: record.userId },
      data: { passwordHash, mustChangePassword: false },
    });
    await tx.refreshToken.updateMany({
      where: { userId: record.userId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
  });
}

export async function changePassword(input: {
  userId: string;
  currentPassword: string;
  newPassword: string;
}): Promise<void> {
  const prisma = requireDb();
  const user = await prisma.user.findUnique({ where: { id: input.userId } });
  if (!user) {
    throw new AppError({ statusCode: 404, code: 'USER_NOT_FOUND', message: 'User not found.' });
  }

  const ok = await verifyPassword(input.currentPassword, user.passwordHash);
  if (!ok) {
    throw new AppError({
      statusCode: 400,
      code: 'INVALID_CURRENT_PASSWORD',
      message: 'Current password is incorrect.',
    });
  }

  const passwordHash = await hashPassword(input.newPassword);
  await prisma.$transaction([
    prisma.user.update({
      where: { id: input.userId },
      data: { passwordHash, mustChangePassword: false },
    }),
    prisma.refreshToken.updateMany({
      where: { userId: input.userId, revokedAt: null },
      data: { revokedAt: new Date() },
    }),
  ]);
}

export async function createStaffInvitation(input: {
  actorId: string;
  name: string;
  email: string;
  role: Role;
  requestId?: string;
}): Promise<{
  id: string;
  email: string;
  role: Role;
  expiresAt: Date;
  inviteUrl: string;
  emailSent: boolean;
  emailError?: string;
  devToken?: string;
}> {
  if (input.role === Role.CUSTOMER || input.role === Role.ADMIN) {
    throw new AppError({
      statusCode: 422,
      code: 'INVALID_INVITATION_ROLE',
      message: 'Staff invitations can only assign DISPATCHER, FLEET_MANAGER, or DRIVER.',
    });
  }

  const prisma = requireDb();
  const existingUser = await prisma.user.findUnique({ where: { email: input.email } });
  if (existingUser) {
    throw new AppError({
      statusCode: 409,
      code: 'EMAIL_ALREADY_EXISTS',
      message: 'A user with this email already exists.',
    });
  }

  const rawToken = generateOpaqueToken(32);
  const expiresAt = new Date(Date.now() + 48 * 60 * 60 * 1000);

  const invitation = await prisma.$transaction(async (tx) => {
    const created = await tx.staffInvitation.create({
      data: {
        name: input.name,
        email: input.email,
        role: input.role,
        tokenHash: sha256Hex(rawToken),
        expiresAt,
        invitedById: input.actorId,
      },
    });

    await recordAuditLog(tx, {
      actorId: input.actorId,
      action: 'STAFF_INVITATION_CREATED',
      resourceType: 'StaffInvitation',
      resourceId: created.id,
      requestId: input.requestId,
      metadata: { email: created.email, role: created.role },
    });

    return created;
  });

  const inviteUrl = `${env.WEB_ORIGIN.replace(/\/$/, '')}/invite/accept?token=${encodeURIComponent(rawToken)}`;
  const emailResult = await sendStaffInvitationEmail({
    to: invitation.email,
    name: invitation.name,
    role: invitation.role,
    inviteUrl,
    expiresAt: invitation.expiresAt,
  });

  return {
    id: invitation.id,
    email: invitation.email,
    role: invitation.role,
    expiresAt: invitation.expiresAt,
    inviteUrl,
    emailSent: emailResult.sent,
    ...(emailResult.reason ? { emailError: emailResult.reason } : {}),
    ...(env.NODE_ENV !== 'production' ? { devToken: rawToken } : {}),
  };
}

export async function resendStaffInvitation(input: {
  actorId: string;
  invitationId: string;
  requestId?: string;
}): Promise<{
  id: string;
  email: string;
  role: Role;
  expiresAt: Date;
  inviteUrl: string;
  emailSent: boolean;
  emailError?: string;
}> {
  const prisma = requireDb();
  const existing = await prisma.staffInvitation.findUnique({
    where: { id: input.invitationId },
  });

  if (!existing) {
    throw new AppError({
      statusCode: 404,
      code: 'INVITATION_NOT_FOUND',
      message: 'Staff invitation not found.',
    });
  }
  if (existing.acceptedAt) {
    throw new AppError({
      statusCode: 409,
      code: 'INVITATION_ALREADY_ACCEPTED',
      message: 'This invitation has already been accepted.',
    });
  }

  const rawToken = generateOpaqueToken(32);
  const expiresAt = new Date(Date.now() + 48 * 60 * 60 * 1000);

  const updated = await prisma.$transaction(async (tx) => {
    const saved = await tx.staffInvitation.update({
      where: { id: existing.id },
      data: { tokenHash: sha256Hex(rawToken), expiresAt },
    });

    await recordAuditLog(tx, {
      actorId: input.actorId,
      action: 'STAFF_INVITATION_RESENT',
      resourceType: 'StaffInvitation',
      resourceId: saved.id,
      requestId: input.requestId,
      metadata: { email: saved.email, role: saved.role },
    });

    return saved;
  });

  const inviteUrl = `${env.WEB_ORIGIN.replace(/\/$/, '')}/invite/accept?token=${encodeURIComponent(rawToken)}`;
  const emailResult = await sendStaffInvitationEmail({
    to: updated.email,
    name: updated.name,
    role: updated.role,
    inviteUrl,
    expiresAt: updated.expiresAt,
  });

  return {
    id: updated.id,
    email: updated.email,
    role: updated.role,
    expiresAt: updated.expiresAt,
    inviteUrl,
    emailSent: emailResult.sent,
    ...(emailResult.reason ? { emailError: emailResult.reason } : {}),
  };
}

export async function revokeStaffInvitation(input: {
  actorId: string;
  invitationId: string;
  requestId?: string;
}): Promise<void> {
  const prisma = requireDb();
  await prisma.$transaction(async (tx) => {
    const existing = await tx.staffInvitation.findUnique({
      where: { id: input.invitationId },
    });
    if (!existing) {
      throw new AppError({
        statusCode: 404,
        code: 'INVITATION_NOT_FOUND',
        message: 'Staff invitation not found.',
      });
    }
    if (existing.acceptedAt) {
      throw new AppError({
        statusCode: 409,
        code: 'INVITATION_ALREADY_ACCEPTED',
        message: 'Cannot revoke an invitation that has already been accepted.',
      });
    }

    await tx.staffInvitation.delete({ where: { id: existing.id } });

    await recordAuditLog(tx, {
      actorId: input.actorId,
      action: 'STAFF_INVITATION_REVOKED',
      resourceType: 'StaffInvitation',
      resourceId: existing.id,
      requestId: input.requestId,
      metadata: { email: existing.email, role: existing.role },
    });
  });
}

export async function acceptStaffInvitation(input: {
  token: string;
  password: string;
  phone?: string;
}): Promise<{ user: PublicUserDto; tokens: SessionTokens }> {
  const prisma = requireDb();
  const invitation = await prisma.staffInvitation.findUnique({
    where: { tokenHash: sha256Hex(input.token) },
  });

  if (!invitation || invitation.acceptedAt || invitation.expiresAt <= new Date()) {
    throw new AppError({
      statusCode: 400,
      code: 'INVALID_INVITATION_TOKEN',
      message: 'Invitation token is invalid or expired.',
    });
  }

  const passwordHash = await hashPassword(input.password);
  const created = await prisma.$transaction(async (tx) => {
    const claimed = await tx.staffInvitation.updateMany({
      where: { id: invitation.id, acceptedAt: null, expiresAt: { gt: new Date() } },
      data: { acceptedAt: new Date() },
    });
    if (claimed.count === 0) {
      throw new AppError({
        statusCode: 400,
        code: 'INVALID_INVITATION_TOKEN',
        message: 'Invitation token is invalid or expired.',
      });
    }

    const user = await tx.user.create({
      data: {
        name: invitation.name,
        email: invitation.email,
        passwordHash,
        phone: input.phone ?? null,
        role: invitation.role,
        isActive: true,
        mustChangePassword: false,
      },
      select: publicUserSelect,
    });

    await recordAuditLog(tx, {
      actorId: user.id,
      action: 'STAFF_INVITATION_ACCEPTED',
      resourceType: 'User',
      resourceId: user.id,
      metadata: { role: user.role },
    });

    if (user.role === Role.DRIVER) {
      const managers = await tx.user.findMany({
        where: { role: { in: [Role.ADMIN, Role.FLEET_MANAGER] }, isActive: true },
        select: { id: true },
      });
      for (const manager of managers) {
        await createNotification(tx, {
          userId: manager.id,
          type: 'DRIVER_PROFILE_NEEDED',
          title: `New Driver Joined: ${user.name}`,
          body: `${user.email} accepted their invitation. Create their Driver Profile with licence details to enable trip assignments.`,
          resourceType: 'User',
          resourceId: user.id,
        });
      }
    }

    return user;
  });

  const tokens = await createSessionTokens(created.id, created.role);
  return { user: mapPublicUser(created), tokens };
}
