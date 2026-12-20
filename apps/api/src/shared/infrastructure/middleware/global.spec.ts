import express from 'express';
import request from 'supertest';
import { afterAll, expect, it, vi } from 'vitest';
import { EXPECTED_IDENTITY_HEADER } from '@memoflow/transport-contracts';
import { HttpRequestMetricsRecorder } from '../observability/http-request-metrics';
import { applyErrorHandlers } from './error';
import { applyGlobalMiddleware } from './global';

// api:test shares a module cache. Load the host with this file's env mock
// and discard the mocked modules before the next suite imports them.
vi.hoisted(() => {
  vi.resetModules();
});
afterAll(() => {
  vi.resetModules();
});

vi.mock('../config/env.js', () => ({
  env: { MEMOFLOW_WEB_URL: 'https://app.example.test', EAG_READ_PILOT_ENABLED: false },
  getCorsOrigins: () => [],
  isAllCorsOriginsAllowed: () => false,
}));

it('permits the canonical Web identity header only on existing approved origins', async () => {
  const app = express();
  applyGlobalMiddleware(app, new HttpRequestMetricsRecorder());
  applyErrorHandlers(app);

  const preflight = (origin: string) =>
    request(app)
      .options('/api/auth/account-security/change-email')
      .set('Origin', origin)
      .set('Access-Control-Request-Method', 'POST')
      .set('Access-Control-Request-Headers', 'content-type,' + EXPECTED_IDENTITY_HEADER);

  const allowed = await preflight('https://app.example.test');
  expect(allowed.statusCode).toBe(204);
  expect(allowed.headers['access-control-allow-origin']).toBe('https://app.example.test');
  expect(allowed.headers['access-control-allow-credentials']).toBe('true');
  expect(
    String(allowed.headers['access-control-allow-headers']).toLowerCase().split(/,\s*/),
  ).toContain(EXPECTED_IDENTITY_HEADER);

  const denied = await preflight('https://other.example.test');
  expect(denied.statusCode).toBe(403);
  expect(denied.headers['access-control-allow-origin']).toBeUndefined();
  expect(denied.headers['access-control-allow-headers']).toBeUndefined();
});
