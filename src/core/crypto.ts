import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import bcrypt from 'bcryptjs';

export async function hashPassword(plain: string): Promise<string> {
  return bcrypt.hash(plain, 10);
}

export async function verifyPassword(plain: string, hash: string): Promise<boolean> {
  return bcrypt.compare(plain, hash);
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function generateOpaqueToken(bytes = 32): string {
  return randomBytes(bytes).toString('base64url');
}

export function generateTrackingCode(): string {
  const chunk = randomBytes(5).toString('hex').toUpperCase();
  return `FO-${chunk.slice(0, 4)}-${chunk.slice(4, 10)}`;
}

export function generateTripCode(): string {
  const datePart = new Date().toISOString().slice(2, 10).replaceAll('-', '');
  const randomPart = randomBytes(3).toString('hex').toUpperCase();
  return `TRP-${datePart}-${randomPart}`;
}

export function generateMerchantTranId(): string {
  const stamp = Date.now().toString(36).toUpperCase();
  const rand = randomBytes(4).toString('hex').toUpperCase();
  return `FOP-${stamp}-${rand}`;
}

export function generateSixDigitOtp(): string {
  return String(randomInt(0, 1_000_000)).padStart(6, '0');
}

export function safeEqualHex(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) {
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}

export interface SignedTokenPayload {
  sub: string;
  role: string;
  type: 'access' | 'refresh';
  iat: number;
  exp: number;
  jti: string;
  fam?: string;
}

function base64UrlEncode(input: string): string {
  return Buffer.from(input, 'utf8').toString('base64url');
}

function base64UrlDecode(input: string): string {
  return Buffer.from(input, 'base64url').toString('utf8');
}

/**
 * Lightweight, dependency-free HS256 JWT signer using Node.js crypto.
 * Uses constant-time signature verification and rejects expired/malformed tokens.
 */
export function signToken(
  payload: Omit<SignedTokenPayload, 'iat' | 'exp' | 'jti'>,
  secret: string,
  ttlSeconds: number,
): { token: string; jti: string; expiresAt: Date } {
  const iat = Math.floor(Date.now() / 1000);
  const exp = iat + ttlSeconds;
  const jti = generateOpaqueToken(16);

  const header = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = base64UrlEncode(JSON.stringify({ ...payload, iat, exp, jti }));
  const signature = createHmac('sha256', secret).update(`${header}.${body}`).digest('base64url');

  return {
    token: `${header}.${body}.${signature}`,
    jti,
    expiresAt: new Date(exp * 1000),
  };
}

export function verifyToken(token: string, secret: string): SignedTokenPayload | null {
  const parts = token.split('.');
  if (parts.length !== 3) {
    return null;
  }

  const [headerPart, bodyPart, signaturePart] = parts;
  if (!headerPart || !bodyPart || !signaturePart) {
    return null;
  }

  const expectedSig = createHmac('sha256', secret)
    .update(`${headerPart}.${bodyPart}`)
    .digest('base64url');

  if (!safeEqualHex(signaturePart, expectedSig)) {
    return null;
  }

  try {
    const header = JSON.parse(base64UrlDecode(headerPart)) as { alg?: unknown; typ?: unknown };
    if (header.alg !== 'HS256' || (header.typ !== undefined && header.typ !== 'JWT')) {
      return null;
    }

    const parsed = JSON.parse(base64UrlDecode(bodyPart)) as Partial<SignedTokenPayload>;
    if (
      typeof parsed.sub !== 'string' ||
      typeof parsed.role !== 'string' ||
      (parsed.type !== 'access' && parsed.type !== 'refresh') ||
      typeof parsed.iat !== 'number' ||
      typeof parsed.exp !== 'number' ||
      typeof parsed.jti !== 'string'
    ) {
      return null;
    }

    const nowSec = Math.floor(Date.now() / 1000);
    if (parsed.exp <= nowSec) {
      return null;
    }

    return parsed as SignedTokenPayload;
  } catch {
    return null;
  }
}
