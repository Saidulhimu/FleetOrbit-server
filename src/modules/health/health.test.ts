import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../../app';
import * as database from '../../config/database';

describe('Health endpoints', () => {
  it('returns 200 ok with request ID header on GET /api/v1/health', async () => {
    const app = createApp();
    const response = await request(app).get('/api/v1/health');

    expect(response.status).toBe(200);
    expect(response.headers['x-request-id']).toBeTruthy();
    expect(response.body.data.service).toBe('fleetorbit-server');
    expect(response.body.data.status).toBe('ok');
    expect(response.body.data.currency).toBe('BDT');
  });

  it('returns 200 ready when database readiness check succeeds', async () => {
    vi.spyOn(database, 'checkDatabaseReadiness').mockResolvedValue({ status: 'ready' });
    const app = createApp();
    const response = await request(app).get('/api/v1/ready');

    expect(response.status).toBe(200);
    expect(response.body.data.status).toBe('ready');
    expect(response.body.data.checks.database).toBe('up');
  });

  it('returns 503 DATABASE_NOT_CONFIGURED when DATABASE_URL is absent', async () => {
    vi.spyOn(database, 'checkDatabaseReadiness').mockResolvedValue({
      status: 'not_configured',
      message: 'DATABASE_URL is not configured yet.',
    });
    const app = createApp();
    const response = await request(app).get('/api/v1/ready');

    expect(response.status).toBe(503);
    expect(response.body.error.code).toBe('DATABASE_NOT_CONFIGURED');
  });

  it('returns 404 ROUTE_NOT_FOUND for unknown routes', async () => {
    const app = createApp();
    const response = await request(app).get('/api/v1/does-not-exist');

    expect(response.status).toBe(404);
    expect(response.body.error.code).toBe('ROUTE_NOT_FOUND');
    expect(response.body.error.requestId).toBeTruthy();
  });
});
