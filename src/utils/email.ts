import { env } from '../config/env';
import { logger } from './logger';

interface SendEmailInput {
  to: string;
  subject: string;
  html: string;
  text: string;
}

export interface SendEmailResult {
  sent: boolean;
  reason?: string;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function wrapBrandTemplate(title: string, bodyHtml: string): string {
  return `<!doctype html>
<html lang="en">
  <body style="margin:0;padding:0;background:#f6f8fb;font-family:Inter,Arial,sans-serif;color:#0f172a;">
    <div style="max-width:560px;margin:32px auto;background:#ffffff;border:1px solid #e2e8f0;border-radius:14px;overflow:hidden;">
      <div style="background:#0b1b33;padding:24px 28px;color:#ffffff;">
        <div style="font-size:20px;font-weight:700;letter-spacing:-0.02em;">
          Fleet<span style="color:#2563eb;">Orbit</span>
        </div>
        <div style="margin-top:4px;font-size:12px;color:#94a3b8;">Every load, in its right orbit.</div>
      </div>
      <div style="padding:28px;">
        <h1 style="margin:0 0 12px;font-size:20px;color:#0b1b33;">${escapeHtml(title)}</h1>
        ${bodyHtml}
      </div>
      <div style="padding:16px 28px;background:#f8fafc;border-top:1px solid #e2e8f0;font-size:11px;color:#64748b;">
        Fleet Orbit Logistics Ltd. · Dhaka, Bangladesh
      </div>
    </div>
  </body>
</html>`;
}

/**
 * Lightweight transactional email sender using the Resend REST API.
 * Gracefully degrades when RESEND_API_KEY is not configured so local dev and
 * initial deploys never crash.
 */
export async function sendEmail(input: SendEmailInput): Promise<SendEmailResult> {
  if (!env.RESEND_API_KEY) {
    logger.warn('Email skipped: RESEND_API_KEY not configured', {
      to: input.to,
      subject: input.subject,
    });
    return { sent: false, reason: 'RESEND_API_KEY is not configured.' };
  }

  try {
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.RESEND_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: env.EMAIL_FROM,
        to: [input.to],
        subject: input.subject,
        html: input.html,
        text: input.text,
      }),
      signal: AbortSignal.timeout(10_000),
    });

    if (!response.ok) {
      const errorText = await response.text();
      logger.error('Resend email delivery failed', {
        status: response.status,
        to: input.to,
        body: errorText.slice(0, 300),
      });
      return { sent: false, reason: `Email provider returned ${response.status}.` };
    }

    return { sent: true };
  } catch (error) {
    logger.error('Resend email request error', {
      to: input.to,
      message: error instanceof Error ? error.message : 'Unknown error',
    });
    return { sent: false, reason: 'Email delivery failed due to a network error.' };
  }
}

export async function sendStaffInvitationEmail(input: {
  to: string;
  name: string;
  role: string;
  inviteUrl: string;
  expiresAt: Date;
}): Promise<SendEmailResult> {
  const safeName = escapeHtml(input.name);
  const safeRole = escapeHtml(input.role.replaceAll('_', ' '));
  const safeUrl = escapeHtml(input.inviteUrl);
  const expiresLabel = input.expiresAt.toUTCString();

  return sendEmail({
    to: input.to,
    subject: `You're invited to join Fleet Orbit as ${input.role.replaceAll('_', ' ')}`,
    text: `Hello ${input.name},\n\nYou have been invited to join Fleet Orbit as ${input.role.replaceAll('_', ' ')}.\nActivate your account here (expires ${expiresLabel}):\n${input.inviteUrl}\n`,
    html: wrapBrandTemplate(
      'Staff Account Invitation',
      `<p style="margin:0 0 14px;font-size:14px;line-height:1.6;">Hello <strong>${safeName}</strong>,</p>
       <p style="margin:0 0 18px;font-size:14px;line-height:1.6;">You have been invited to join the Fleet Orbit operations team as <strong>${safeRole}</strong>. Click the button below to set your password and activate your account.</p>
       <p style="margin:24px 0;">
         <a href="${safeUrl}" style="display:inline-block;background:#2563eb;color:#ffffff;text-decoration:none;font-weight:600;font-size:14px;padding:12px 22px;border-radius:8px;">Activate Staff Account</a>
       </p>
       <p style="margin:14px 0 0;font-size:12px;color:#64748b;word-break:break-all;">Or copy this link: ${safeUrl}</p>
       <p style="margin:12px 0 0;font-size:12px;color:#64748b;">This single-use link expires on ${escapeHtml(expiresLabel)}.</p>`,
    ),
  });
}

export async function sendPasswordResetEmail(input: {
  to: string;
  name: string;
  resetUrl: string;
}): Promise<SendEmailResult> {
  const safeName = escapeHtml(input.name);
  const safeUrl = escapeHtml(input.resetUrl);

  return sendEmail({
    to: input.to,
    subject: 'Reset your Fleet Orbit password',
    text: `Hello ${input.name},\n\nReset your Fleet Orbit password using this link (expires in 1 hour):\n${input.resetUrl}\n\nIf you did not request this, you can safely ignore this email.`,
    html: wrapBrandTemplate(
      'Reset Your Password',
      `<p style="margin:0 0 14px;font-size:14px;line-height:1.6;">Hello <strong>${safeName}</strong>,</p>
       <p style="margin:0 0 18px;font-size:14px;line-height:1.6;">We received a request to reset your Fleet Orbit password. Click the button below to choose a new password.</p>
       <p style="margin:24px 0;">
         <a href="${safeUrl}" style="display:inline-block;background:#0b1b33;color:#ffffff;text-decoration:none;font-weight:600;font-size:14px;padding:12px 22px;border-radius:8px;">Reset Password</a>
       </p>
       <p style="margin:14px 0 0;font-size:12px;color:#64748b;word-break:break-all;">Or copy this link: ${safeUrl}</p>
       <p style="margin:12px 0 0;font-size:12px;color:#64748b;">This link expires in 1 hour. If you did not request it, safely ignore this email.</p>`,
    ),
  });
}
