import express from 'express';
import request from 'supertest';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { ServerInfoSchema } from '@memoflow/cloud-auth-contracts';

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
    AUTH_BASE_URL: 'https://memoflow.example.com/api/auth',
    POWERSYNC_URL: 'https://sync.example.com',
    MOBILE_MIN_CLIENT_VERSION: '0.1.0',
  },
  getGithubOAuthConfig: () => ({ clientId: 'id', clientSecret: 'secret' }),
}));

import { buildServerInfoPayload, serverInfoController } from './server-info.controller';

describe('buildServerInfoPayload', () => {
  it('derives apiBase/authBase from the canonical auth base', () => {
    expect(
      buildServerInfoPayload({
        authBaseUrl: 'https://memoflow.example.com/api/auth/',
        requestOrigin: 'http://internal:3000',
        powersyncUrl: 'https://sync.example.com',
        githubEnabled: true,
        minClientVersion: '0.1.0',
      }),
    ).toEqual({
      apiBase: 'https://memoflow.example.com',
      authBase: 'https://memoflow.example.com/api/auth',
      powersync: { configured: true, url: 'https://sync.example.com' },
      github: { enabled: true },
      minClientVersion: '0.1.0',
    });
  });

  it('falls back to the request origin when no canonical auth base is configured', () => {
    const payload = buildServerInfoPayload({
      requestOrigin: 'https://self.hosted.example',
      githubEnabled: false,
      minClientVersion: '0.1.0',
    });
    expect(payload.apiBase).toBe('https://self.hosted.example');
    expect(payload.authBase).toBe('https://self.hosted.example/api/auth');
    expect(payload.powersync).toEqual({ configured: false, url: null });
  });

  it('conforms to the shared client discovery contract', () => {
    const payload = buildServerInfoPayload({
      authBaseUrl: 'https://memoflow.example.com/api/auth',
      requestOrigin: 'https://memoflow.example.com',
      powersyncUrl: 'https://sync.example.com',
      githubEnabled: true,
      minClientVersion: '0.1.0',
    });
    expect(ServerInfoSchema.safeParse(payload).success).toBe(true);
  });

  it('never leaks version, memory or uptime onto the discovery payload', () => {
    const payload = buildServerInfoPayload({
      authBaseUrl: 'https://memoflow.example.com/api/auth',
      requestOrigin: 'https://memoflow.example.com',
      githubEnabled: true,
      minClientVersion: '0.1.0',
    });
    const serialized = JSON.stringify(payload);
    expect(serialized).not.toMatch(/memory|uptime|nodeVersion|environment/i);
    expect(Object.keys(payload).sort()).toEqual(
      ['apiBase', 'authBase', 'github', 'minClientVersion', 'powersync'].sort(),
    );
  });
});

describe('GET /api/v1/server-info', () => {
  it('answers unauthenticated with the Result envelope and a short cache', async () => {
    const app = express();
    app.get('/api/v1/server-info', serverInfoController.getServerInfo);

    const response = await request(app).get('/api/v1/server-info');

    expect(response.status).toBe(200);
    expect(response.headers['cache-control']).toContain('max-age=300');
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
  });
});
