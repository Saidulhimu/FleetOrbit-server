import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../../app';
import { Role } from '@prisma/client';
import { consumeSocketTicket, issueSocketTicket } from '../../utils/socketTicket';

describe('Security & API contract boundaries', () => {
  it('blocks protected endpoints with 401 UNAUTHENTICATED when no cookie or bearer token is present', async () => {
    const app = createApp();
    const responses = await Promise.all([
      request(app).get('/api/v1/auth/me'),
      request(app).get('/api/v1/shipments'),
      request(app).get('/api/v1/trips'),
      request(app).get('/api/v1/vehicles'),
      request(app).get('/api/v1/reports/overview'),
    ]);

    for (const res of responses) {
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('UNAUTHENTICATED');
    }
  });

  it('blocks cross-origin unsafe requests via CSRF origin check', async () => {
    const app = createApp();
    const res = await request(app)
      .post('/api/v1/auth/login')
      .set('Origin', 'https://evil.example.com')
      .send({ email: 'a@b.com', password: 'password123' });

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('INVALID_ORIGIN');
  });

  it('issues single-use socket tickets that cannot be replayed', () => {
    const issued = issueSocketTicket({
      userId: 'user_abc',
      role: Role.DISPATCHER,
      driverProfileId: null,
    });

    const first = consumeSocketTicket(issued.ticket);
    const replay = consumeSocketTicket(issued.ticket);

    expect(first?.userId).toBe('user_abc');
    expect(first?.role).toBe(Role.DISPATCHER);
    expect(replay).toBeNull();
  });

  it('keeps payment browser return endpoints non-authoritative (BR-15)', async () => {
    const app = createApp();
    const res = await request(app).post('/api/v1/payments/success').send({ tran_id: 'FOP-123' });

    expect(res.status).toBe(200);
    expect(res.body.data.authoritative).toBe(false);
  });

  it('exposes auth providers config and validates Google sign-in payloads', async () => {
    const app = createApp();
    const providersRes = await request(app).get('/api/v1/auth/providers');
    expect(providersRes.status).toBe(200);
    expect(typeof providersRes.body.data.googleEnabled).toBe('boolean');

    const badPayload = await request(app).post('/api/v1/auth/google').send({ credential: 'short' });
    expect(badPayload.status).toBe(400);
    expect(badPayload.body.error.code).toBe('VALIDATION_ERROR');
  });
});
