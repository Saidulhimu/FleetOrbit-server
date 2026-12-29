import { Role } from '@prisma/client';
import { z } from 'zod';

export const registerSchema = z.object({
  name: z.string().trim().min(2).max(100),
  email: z.string().trim().toLowerCase().email().max(160),
  password: z.string().min(8).max(128),
  phone: z.string().trim().min(7).max(24).optional(),
});

export const loginSchema = z.object({
  email: z.string().trim().toLowerCase().email().max(160),
  password: z.string().min(1).max(128),
});

export const googleLoginSchema = z.object({
  credential: z.string().trim().min(20).max(4096),
});

export const forgotPasswordSchema = z.object({
  email: z.string().trim().toLowerCase().email().max(160),
});

export const resetPasswordSchema = z.object({
  token: z.string().min(16).max(256),
  password: z.string().min(8).max(128),
});

export const createInvitationSchema = z.object({
  name: z.string().trim().min(2).max(100),
  email: z.string().trim().toLowerCase().email().max(160),
  role: z.enum([Role.ADMIN, Role.DISPATCHER, Role.FLEET_MANAGER, Role.DRIVER]),
});

export const acceptInvitationSchema = z.object({
  token: z.string().min(16).max(256),
  password: z.string().min(8).max(128),
  phone: z.string().trim().min(7).max(24).optional(),
});

export const changePasswordSchema = z.object({
  currentPassword: z.string().min(1).max(128),
  newPassword: z.string().min(8).max(128),
});
