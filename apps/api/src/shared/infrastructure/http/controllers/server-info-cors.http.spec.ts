/**
 * Real-HTTP cross-boundary checks for the M1-A server seam (#1687):
 * Express CORS preflight from the Capacitor `https://localhost` origin, the
 * unauthenticated server-info response, the Helmet CORP header that must not
 * block a CORS fetch, and a Bearer-token call reaching a protected route.
 *
 * supertest drives a real ephemeral HTTP listener through the real global
 * middleware and controller — only the identity provider is stubbed.
 */
import express from 'express';
import request from 'supertest';
import { afterAll, describe, expect, it, vi } from 'vitest';

// api:test shares a module cache. Load the host with this file's env mock
// and discard the mocked modules before the next suite imports them.
vi.hoisted(() => {
  vi.resetModules();
});
afterAll(() => {
  vi.resetModules();
});

vi.mock('../../config/env.js', () => ({
  env: {
    MEMOFLOW_WEB_URL: 'https://app.example.test',
    EAG_READ_PILOT_ENABLED: false,
    LOCAL_VALIDATION: false,
    AUTH_BASE_URL: 'https://memoflow.example.com/api/auth',
    POWERSYNC_URL: 'https://sync.example.com',
    MOBILE_MIN_CLIENT_VERSION: '0.1.0',
    AUTH_REQUIRE_EMAIL_VERIFICATION: false,
  },
  getCorsOrigins: () => [],
  isAllCorsOriginsAllowed: () => false,
  getGithubOAuthConfig: () => ({ clientId: 'id', clientSecret: 'secret' }),
}));

import { HttpRequestMetricsRecorder } from '../../observability/http-request-metrics';
import { applyErrorHandlers } from '../../middleware/error';
import { applyGlobalMiddleware } from '../../middleware/global';
import { createAuthMiddleware } from '../middlewares/auth-middleware';
import { serverInfoController } from './server-info.controller';

function buildApp() {
  const app = express();
  applyGlobalMiddleware(app, new HttpRequestMetricsRecorder());

  const cloudAuth = {
    resolveNodePrincipal: async (headers: Record<string, unknown>) => {
      const authorization = headers.authorization;
      const token =
        typeof authorization === 'string' && authorization.startsWith('Bearer ')
          ? authorization.slice('Bearer '.length).trim()
          : null;
      if (token !== 'valid-session-token') return null;
      return {
        identityId: 'user-1',
        sessionId: 'session-1',
        email: 'user@example.com',
        emailVerified: false,
      };
    },
  };

  app.get('/api/v1/server-info', serverInfoController.getServerInfo);
  app.get('/api/v1/ping', createAuthMiddleware(cloudAuth as never), (req, res) => {
    res.json({ ok: true, identityId: (req as { user?: { identityId: string } }).user?.identityId });
  });
  applyErrorHandlers(app);
  return app;
}

const CAPACITOR_ORIGIN = 'https://localhost';

describe('M1-A server boundary over real HTTP', () => {
  it('allows bundled email registration through the auth preflight', async () => {
    const response = await request(buildApp())
      .options('/api/auth/sign-up/email')
      .set('Origin', CAPACITOR_ORIGIN)
      .set('Access-Control-Request-Method', 'POST')
      .set('Access-Control-Request-Headers', 'content-type');
    expect(response.status).toBe(204);
    expect(response.headers['access-control-allow-origin']).toBe(CAPACITOR_ORIGIN);
    expect(response.headers['access-control-allow-credentials']).toBe('true');
    expect(response.headers['access-control-allow-methods']).toContain('POST');
    expect(response.headers['access-control-allow-headers'].toLowerCase()).toContain(
      'content-type',
    );
  });

  it('answers CORS preflight from the Capacitor https://localhost origin', async () => {
    const response = await request(buildApp())
      .options('/api/v1/ping')
      .set('Origin', CAPACITOR_ORIGIN)
      .set('Access-Control-Request-Method', 'GET')
      .set('Access-Control-Request-Headers', 'authorization');

    expect(response.status).toBe(204);
    expect(response.headers['access-control-allow-origin']).toBe(CAPACITOR_ORIGIN);
    expect(String(response.headers['access-control-allow-headers']).toLowerCase()).toContain(
      'authorization',
    );
  });

  it('serves server-info unauthenticated with the minimal contract and a readable CORS response', async () => {
    const response = await request(buildApp())
      .get('/api/v1/server-info')
      .set('Origin', CAPACITOR_ORIGIN);

    expect(response.status).toBe(200);
    expect(response.headers['access-control-allow-origin']).toBe(CAPACITOR_ORIGIN);
    // Helmet's default CORP header stays; a CORS-approved fetch can still read it.
    expect(response.headers['cross-origin-resource-policy']).toBe('same-origin');
    expect(response.body).toMatchObject({
      ok: true,
      data: {
        apiBase: 'https://memoflow.example.com',
        authBase: 'https://memoflow.example.com/api/auth',
        powersync: { configured: true, url: 'https://sync.example.com' },
        github: { enabled: true },
        minClientVersion: '0.1.0',
      },
    });
    const serialized = JSON.stringify(response.body);
    expect(serialized).not.toMatch(/memory|uptime|nodeVersion|environment/i);
  });

  it('accepts a Bearer session token on a protected route and rejects a missing/invalid one', async () => {
    const app = buildApp();

    const ok = await request(app)
      .get('/api/v1/ping')
      .set('Origin', CAPACITOR_ORIGIN)
      .set('Authorization', 'Bearer valid-session-token');
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ ok: true, identityId: 'user-1' });

    const missing = await request(app).get('/api/v1/ping').set('Origin', CAPACITOR_ORIGIN);
    expect(missing.status).toBe(401);

    const invalid = await request(app)
      .get('/api/v1/ping')
      .set('Origin', CAPACITOR_ORIGIN)
      .set('Authorization', 'Bearer nope');
    expect(invalid.status).toBe(401);
  });

  it('rejects an unknown browser origin (no wildcard)', async () => {
    const response = await request(buildApp())
      .options('/api/v1/ping')
      .set('Origin', 'https://evil.example.test')
      .set('Access-Control-Request-Method', 'GET');

    expect(response.status).toBe(403);
    expect(response.headers['access-control-allow-origin']).toBeUndefined();
  });
});
