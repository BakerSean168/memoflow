import { describe, expect, it, vi } from 'vitest';
import { protocol } from 'electron';

const netFetch = vi.fn();
vi.mock('electron', () => ({
  net: { fetch: (...args: unknown[]) => netFetch(...args) },
  protocol: { registerSchemesAsPrivileged: vi.fn() },
  safeStorage: {
    decryptStringAsync: vi.fn(async () => ({ result: '{}', shouldReEncrypt: false })),
  },
  app: { getPath: vi.fn(() => '/mock/path') },
}));

import {
  backendUrlForStableUrl,
  bindT3StableOrigin,
  isStableOriginUrl,
  registerT3StableSchemePrivileges,
  T3_STABLE_ORIGIN,
  T3_STABLE_URL,
} from './t3-stable-origin';

function fakeSession() {
  const handlers = new Map<string, (request: Request) => Promise<Response>>();
  return {
    protocol: {
      handle: vi.fn((scheme: string, handler: (request: Request) => Promise<Response>) =>
        handlers.set(scheme, handler),
      ),
      unhandle: vi.fn((scheme: string) => handlers.delete(scheme)),
    },
    handler: (scheme = 'memoflow-t3') => handlers.get(scheme),
  };
}

describe('T3 stable frontend origin (#1984)', () => {
  it('exposes a fixed origin and url', () => {
    expect(T3_STABLE_ORIGIN).toBe('memoflow-t3://app');
    expect(T3_STABLE_URL).toBe('memoflow-t3://app/');
  });

  it('recognizes only its own scheme and host', () => {
    expect(isStableOriginUrl('memoflow-t3://app/')).toBe(true);
    expect(isStableOriginUrl('memoflow-t3://app/settings/providers')).toBe(true);
    expect(isStableOriginUrl('memoflow-t3://other/')).toBe(false);
    expect(isStableOriginUrl('http://127.0.0.1:4001/')).toBe(false);
    expect(isStableOriginUrl('t3code://app/')).toBe(false);
  });

  it('maps document, app routes and the built frontend assets to the backend', () => {
    const base = 'http://127.0.0.1:4001';
    expect(backendUrlForStableUrl('memoflow-t3://app/', base)).toBe(base + '/');
    expect(backendUrlForStableUrl('memoflow-t3://app/settings/providers', base)).toBe(
      base + '/settings/providers',
    );
    expect(backendUrlForStableUrl('memoflow-t3://app/?x=1', base)).toBe(base + '/?x=1');
    expect(backendUrlForStableUrl('http://127.0.0.1:4001/', base)).toBeNull();
  });

  it('serves the Vite frontend assets (entry JS, chunks, CSS, fonts, queries) through the scheme', () => {
    const base = 'http://127.0.0.1:4001';
    // The built client is served by the backend's static route; these are its
    // own files, not backend API traffic. Without them React never mounts.
    for (const path of [
      '/assets/index-Cx3bJ9kq.js',
      '/assets/chunk-4f8a1e2b.js',
      '/assets/index-9f2c1a77.css',
      '/assets/inter-var.woff2',
      '/assets/favicon.svg',
      '/assets/index-Cx3bJ9kq.js?v=abc123',
      '/favicon.ico',
      '/manifest.webmanifest',
    ])
      expect(backendUrlForStableUrl('memoflow-t3://app' + path, base)).toBe(base + path);
  });

  it('still rejects backend API, OAuth, well-known, WS and MCP paths plus their /api/assets route', () => {
    const base = 'http://127.0.0.1:4001';
    for (const path of [
      '/api/auth/session',
      '/api/assets/signed/abc',
      '/oauth/token',
      '/.well-known/t3/environment',
      '/ws',
      '/mcp',
    ])
      expect(backendUrlForStableUrl('memoflow-t3://app' + path, base)).toBeNull();
  });

  it('registers the scheme as standard, secure and fetch-capable before ready', () => {
    registerT3StableSchemePrivileges();
    // The mocked protocol records the call; the privileges must keep IndexedDB
    // (secure) and relative-URL/module loading (standard, supportFetchAPI) working.
    const register = vi.mocked(protocol.registerSchemesAsPrivileged);
    expect(register).toHaveBeenCalled();
    const [schemes] = register.mock.calls.at(-1)! as [
      Array<{ scheme: string; privileges: Record<string, unknown> }>,
    ];
    expect(schemes[0].scheme).toBe('memoflow-t3');
    expect(schemes[0].privileges).toMatchObject({
      standard: true,
      secure: true,
      supportFetchAPI: true,
    });
  });

  it('proxies GET/HEAD to the backend static routes and strips anti-framing headers', async () => {
    const session = fakeSession();
    const unbind = bindT3StableOrigin(session as never, {
      httpBaseUrl: () => 'http://127.0.0.1:4001',
    });
    const handler = session.handler()!;
    netFetch.mockResolvedValueOnce(
      new Response('<html></html>', {
        status: 200,
        headers: {
          'content-type': 'text/html',
          'content-security-policy': "frame-ancestors 'none'",
        },
      }),
    );
    const response = await handler(new Request('memoflow-t3://app/settings/providers'));
    expect(netFetch).toHaveBeenCalledWith(
      'http://127.0.0.1:4001/settings/providers',
      expect.objectContaining({ method: 'GET', credentials: 'omit' }),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('content-security-policy')).toBeNull();
    expect(await response.text()).toBe('<html></html>');
    unbind();
    expect(session.protocol.unhandle).toHaveBeenCalledWith('memoflow-t3');
  });

  it('rejects non-GET methods and backend API paths without proxying', async () => {
    const session = fakeSession();
    bindT3StableOrigin(session as never, { httpBaseUrl: () => 'http://127.0.0.1:4001' });
    const handler = session.handler()!;
    netFetch.mockClear();
    expect((await handler(new Request('memoflow-t3://app/', { method: 'POST' }))).status).toBe(405);
    expect((await handler(new Request('memoflow-t3://app/api/auth/session'))).status).toBe(404);
    expect(netFetch).not.toHaveBeenCalled();
  });

  it('tracks the backend port on every later request instead of the load-time URL', async () => {
    const session = fakeSession();
    let port = 4001;
    bindT3StableOrigin(session as never, { httpBaseUrl: () => 'http://127.0.0.1:' + port });
    const handler = session.handler()!;
    netFetch.mockResolvedValueOnce(new Response('<html></html>', { status: 200 }));
    await handler(new Request('memoflow-t3://app/settings/providers'));
    port = 4099;
    netFetch.mockResolvedValueOnce(new Response('<html></html>', { status: 200 }));
    await handler(new Request('memoflow-t3://app/'));
    expect(netFetch.mock.calls.map(([url]) => url)).toEqual([
      'http://127.0.0.1:4001/settings/providers',
      'http://127.0.0.1:4099/',
    ]);
  });

  it('proxies GET/HEAD for assets and keeps method/redirect/credential MIME rules intact', async () => {
    const session = fakeSession();
    bindT3StableOrigin(session as never, { httpBaseUrl: () => 'http://127.0.0.1:4001' });
    const handler = session.handler()!;
    netFetch.mockClear();
    // The entry module loads through the scheme and keeps its JS MIME type.
    netFetch.mockResolvedValueOnce(
      new Response('console.log(1)', {
        status: 200,
        headers: { 'content-type': 'text/javascript; charset=utf-8' },
      }),
    );
    const js = await handler(
      new Request('memoflow-t3://app/assets/index-Cx3bJ9kq.js', {
        headers: { accept: '*/*' },
      }),
    );
    expect(js.status).toBe(200);
    expect(js.headers.get('content-type')).toBe('text/javascript; charset=utf-8');
    // A HEAD probe never forwards a body.
    netFetch.mockResolvedValueOnce(
      new Response('', { status: 200, headers: { 'content-type': 'text/css' } }),
    );
    const head = await handler(
      new Request('memoflow-t3://app/assets/index-9f2c1a77.css', { method: 'HEAD' }),
    );
    expect(head.status).toBe(200);
    expect(await head.text()).toBe('');
    expect(netFetch).toHaveBeenLastCalledWith(
      'http://127.0.0.1:4001/assets/index-9f2c1a77.css',
      expect.objectContaining({
        method: 'HEAD',
        credentials: 'omit',
        redirect: 'error',
      }),
    );
    // Backend asset routes are still refused without proxying.
    expect((await handler(new Request('memoflow-t3://app/api/assets/abc'))).status).toBe(404);
    expect(netFetch).toHaveBeenCalledTimes(2);
  });

  it('returns 502 when the backend is unreachable', async () => {
    const session = fakeSession();
    bindT3StableOrigin(session as never, { httpBaseUrl: () => 'http://127.0.0.1:4001' });
    netFetch.mockRejectedValueOnce(new Error('refused'));
    const response = await session.handler()!(new Request('memoflow-t3://app/'));
    expect(response.status).toBe(502);
  });
});
