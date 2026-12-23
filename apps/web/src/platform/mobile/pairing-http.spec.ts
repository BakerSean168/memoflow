import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PAIRING_OAUTH_ACCESS_TOKEN_TYPE,
  PAIRING_OAUTH_CLIENT_DEVICE_TYPE,
  PAIRING_OAUTH_CLIENT_LABEL,
  PAIRING_OAUTH_GRANT_TYPE,
  PAIRING_OAUTH_SCOPE,
  PAIRING_OAUTH_SCOPES,
  PAIRING_OAUTH_SUBJECT_TOKEN_TYPE,
  PAIRING_ROUTES,
  PairingHttpError,
  createPairingHttpTransport,
  createPairingLocalNetworkPermissionRequester,
  encodePairingOAuthExchangeBody,
  isPrivateLanHost,
  normalizePairingTarget,
  resolvePairingLanBridge,
  type PairingLanBridge,
  type PairingLanNativeResponse,
} from './pairing-http';

const DESKTOP = 'http://192.168.1.20:4001';

const ENVIRONMENT = {
  environmentId: 'environment-a',
  label: 'My Desktop',
  platform: { os: 'linux', arch: 'x64' },
  serverVersion: '1.2.3',
  orchestrationProtocolVersion: 2,
  capabilities: {},
};

const TOKEN_RESPONSE = {
  access_token: 'access-token-secret',
  issued_token_type: PAIRING_OAUTH_ACCESS_TOKEN_TYPE,
  token_type: 'Bearer',
  expires_in: 3600,
  scope: 'orchestration:read orchestration:operate',
};

function createBridge(overrides: Partial<PairingLanBridge> = {}) {
  const bridge = {
    describe: vi.fn(async (): Promise<PairingLanNativeResponse> => ({
      status: 200,
      data: ENVIRONMENT,
    })),
    exchange: vi.fn(async (): Promise<PairingLanNativeResponse> => ({
      status: 200,
      data: TOKEN_RESPONSE,
    })),
    session: vi.fn(async (): Promise<PairingLanNativeResponse> => ({
      status: 200,
      data: {
        authenticated: true,
        scopes: ['orchestration:read'],
        permissions: ['orchestration:read'],
        sessionId: 'session-a',
      },
    })),
    issueRpcTicket: vi.fn(async (): Promise<PairingLanNativeResponse> => ({
      status: 200,
      data: { ticket: 'rpc-ticket-secret', expiresAt: '2027-01-01T00:00:00.000Z' },
    })),
    abort: vi.fn(async () => undefined),
    requestLocalNetworkPermission: vi.fn(async () => ({ granted: true })),
    ...overrides,
  };
  return bridge;
}

afterEach(() => {
  delete (globalThis as { Capacitor?: unknown }).Capacitor;
  vi.restoreAllMocks();
});

describe('fixed pairing routes and OAuth request encoding', () => {
  it('maps exactly the four fixed T3 environment routes', () => {
    expect(PAIRING_ROUTES).toEqual({
      describe: '/.well-known/t3/environment',
      exchange: '/oauth/token',
      session: '/api/auth/session',
      issueRpcTicket: '/api/auth/websocket-ticket/rpc',
    });
  });

  it('encodes the OAuth token exchange body with fixed URNs, scope and mobile device type', () => {
    const body = encodePairingOAuthExchangeBody('pair+secret/=& value');
    expect(body).toContain(`grant_type=${encodeURIComponent(PAIRING_OAUTH_GRANT_TYPE)}`);
    expect(body).toContain(
      `subject_token_type=${encodeURIComponent(PAIRING_OAUTH_SUBJECT_TOKEN_TYPE)}`,
    );
    expect(body).toContain(
      `requested_token_type=${encodeURIComponent(PAIRING_OAUTH_ACCESS_TOKEN_TYPE)}`,
    );
    expect(body).toContain('scope=orchestration%3Aread+orchestration%3Aoperate');
    expect(body).toContain(`client_device_type=${PAIRING_OAUTH_CLIENT_DEVICE_TYPE}`);
    expect(body).toContain(`client_label=MemoFlow+mobile`);
    expect(body).toContain('subject_token=pair%2Bsecret%2F%3D%26+value');
    expect(PAIRING_OAUTH_GRANT_TYPE).toBe('urn:ietf:params:oauth:grant-type:token-exchange');
    expect(PAIRING_OAUTH_SUBJECT_TOKEN_TYPE).toBe(
      'urn:t3:params:oauth:token-type:environment-bootstrap',
    );
    expect(PAIRING_OAUTH_ACCESS_TOKEN_TYPE).toBe('urn:ietf:params:oauth:token-type:access_token');
    expect(PAIRING_OAUTH_SCOPE).toBe('orchestration:read orchestration:operate');
    expect(PAIRING_OAUTH_SCOPES).toEqual(['orchestration:read', 'orchestration:operate']);
    expect(PAIRING_OAUTH_CLIENT_DEVICE_TYPE).toBe('mobile');
    expect(body).not.toContain('pair+secret');
  });

  it('rejects an empty credential in the encoder', () => {
    expect(() => encodePairingOAuthExchangeBody('')).toThrow(PairingHttpError);
  });
});

describe('pairing target validation', () => {
  it('accepts private LAN literals and returns their origin', () => {
    expect(normalizePairingTarget('http://192.168.1.20:4001/')).toEqual({
      origin: DESKTOP,
      baseUrl: DESKTOP,
    });
    expect(normalizePairingTarget('http://10.0.0.5:8080').origin).toBe('http://10.0.0.5:8080');
    expect(normalizePairingTarget('http://172.16.5.4:4001').origin).toBe('http://172.16.5.4:4001');
    expect(normalizePairingTarget('http://[fd00::1]:4001').origin).toBe('http://[fd00::1]:4001');
    expect(isPrivateLanHost('192.168.1.20')).toBe(true);
    expect(isPrivateLanHost('fd00::1')).toBe(true);
  });

  it('rejects loopback, unspecified, link-local, public, credentials, paths, queries and bad ports', () => {
    const rejected = [
      'http://127.0.0.1:4001',
      'http://0.0.0.0:4001',
      'http://169.254.1.2:4001',
      'http://8.8.8.8:4001',
      'http://100.64.0.1:4001',
      'http://172.32.0.1:4001',
      'http://[::1]:4001',
      'http://[::]:4001',
      'http://[fe80::1]:4001',
      'http://[ff02::1]:4001',
      'http://[2001:4860:4860::8888]:4001',
      'http://[::ffff:127.0.0.1]:4001',
      'http://user@192.168.1.20:4001',
      'http://user:pass@192.168.1.20:4001',
      'http://192.168.1.20:0',
      'http://192.168.1.20:4001/path',
      'http://192.168.1.20:4001?code=MFPAIR1:secret',
      'http://192.168.1.20:4001#fragment',
      'ftp://192.168.1.20:4001',
      'http://localhost:4001',
      'http://example.test:4001',
      '',
    ];
    for (const baseUrl of rejected) {
      expect(() => normalizePairingTarget(baseUrl), baseUrl).toThrow(PairingHttpError);
      try {
        normalizePairingTarget(baseUrl);
      } catch (error) {
        expect((error as PairingHttpError).code).toBe('invalid-target');
        expect((error as Error).message).not.toContain('MFPAIR1');
      }
    }
  });
});

describe('native bridge transport', () => {
  it('calls only the fixed bridge operations and validates responses', async () => {
    const bridge = createBridge();
    const transport = createPairingHttpTransport(bridge);
    expect(transport).not.toBeNull();

    const descriptor = await transport!.describe(`${DESKTOP}/`);
    expect(descriptor).toEqual({
      environmentId: 'environment-a',
      label: 'My Desktop',
      serverVersion: '1.2.3',
      orchestrationProtocolVersion: 2,
      capabilities: {},
    });
    expect(bridge.describe).toHaveBeenCalledWith({
      baseUrl: DESKTOP,
      requestId: expect.any(String),
    });

    const token = await transport!.exchange(DESKTOP, 'pairing-credential-secret');
    expect(token).toEqual({
      accessToken: 'access-token-secret',
      tokenType: 'Bearer',
      scopes: ['orchestration:read', 'orchestration:operate'],
      expiresInSeconds: 3600,
    });
    const exchangeInput = bridge.exchange.mock.calls[0]?.[0];
    expect(exchangeInput.baseUrl).toBe(DESKTOP);
    expect(exchangeInput.body).toContain(
      'grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Atoken-exchange',
    );
    expect(exchangeInput.body).toContain('scope=orchestration%3Aread+orchestration%3Aoperate');
    expect(exchangeInput.body).toContain('client_device_type=mobile');
    expect(Object.keys(exchangeInput).sort()).toEqual(['baseUrl', 'body', 'requestId']);

    const session = await transport!.session(DESKTOP, 'access-token-secret');
    expect(session).toMatchObject({ authenticated: true, sessionId: 'session-a' });
    expect(bridge.session).toHaveBeenCalledWith({
      baseUrl: DESKTOP,
      accessToken: 'access-token-secret',
      requestId: expect.any(String),
    });

    const ticket = await transport!.issueRpcTicket(DESKTOP, 'access-token-secret');
    expect(ticket).toEqual({
      ticket: 'rpc-ticket-secret',
      expiresAt: '2027-01-01T00:00:00.000Z',
    });
    expect(bridge.issueRpcTicket).toHaveBeenCalledWith({
      baseUrl: DESKTOP,
      accessToken: 'access-token-secret',
      requestId: expect.any(String),
    });
  });

  it('validates OAuth response token type, issued token type and granted scope', async () => {
    const cases = [
      { ...TOKEN_RESPONSE, issued_token_type: 'urn:t3:params:oauth:token-type:access_token' },
      { ...TOKEN_RESPONSE, issued_token_type: undefined },
      { ...TOKEN_RESPONSE, token_type: 'DPoP' },
      { ...TOKEN_RESPONSE, scope: 'orchestration:operate' },
      { ...TOKEN_RESPONSE, scope: '' },
      { ...TOKEN_RESPONSE, expires_in: -1 },
      { ...TOKEN_RESPONSE, access_token: '' },
    ];
    for (const data of cases) {
      const transport = createPairingHttpTransport(
        createBridge({
          exchange: vi.fn(async () => ({ status: 200, data })),
        }),
      )!;
      await expect(transport.exchange(DESKTOP, 'pairing-credential-secret')).rejects.toMatchObject({
        code: 'invalid-response',
      });
    }
  });

  it('rejects redirects without following and sanitizes bridge errors', async () => {
    const transport = createPairingHttpTransport(
      createBridge({
        exchange: vi.fn(async () => ({ status: 302, data: { access_token: 'leak' } })),
      }),
    )!;
    await expect(transport.exchange(DESKTOP, 'pairing-credential-secret')).rejects.toMatchObject({
      code: 'redirect-rejected',
    });

    const throwing = createPairingHttpTransport(
      createBridge({
        describe: vi.fn(async () => {
          throw Object.assign(new Error('redirect to https://evil.test/?credential=secret'), {
            code: 'REDIRECT_REJECTED',
          });
        }),
      }),
    )!;
    await expect(throwing.describe(DESKTOP)).rejects.toMatchObject({
      code: 'redirect-rejected',
      message: 'Pairing request redirect was rejected',
    });
    try {
      await throwing.describe(DESKTOP);
    } catch (error) {
      expect(String(error)).not.toMatch(/evil\.test|credential=secret|pairing-credential/u);
    }
  });

  it('rejects session and ticket malformed responses and HTTP failures without secrets', async () => {
    const unauth = createPairingHttpTransport(
      createBridge({
        session: vi.fn(async () => ({ status: 200, data: { authenticated: false } })),
      }),
    )!;
    await expect(unauth.session(DESKTOP, 'access-token-secret')).resolves.toEqual({
      authenticated: false,
    });

    const rejected = createPairingHttpTransport(
      createBridge({
        session: vi.fn(async () => ({ status: 401 })),
      }),
    )!;
    await expect(rejected.session(DESKTOP, 'access-token-secret')).rejects.toMatchObject({
      code: 'http-status',
      status: 401,
    });

    const badTicket = createPairingHttpTransport(
      createBridge({
        issueRpcTicket: vi.fn(async () => ({
          status: 200,
          data: { ticket: '', expiresAt: 'not-a-date' },
        })),
      }),
    )!;
    await expect(badTicket.issueRpcTicket(DESKTOP, 'access-token-secret')).rejects.toMatchObject({
      code: 'invalid-response',
    });

    const network = createPairingHttpTransport(
      createBridge({
        session: vi.fn(async () => {
          throw Object.assign(
            new Error(`failed ${DESKTOP}/api/auth/session?token=access-token-secret`),
            {
              code: 'NETWORK_TIMEOUT',
            },
          );
        }),
      }),
    )!;
    try {
      await network.session(DESKTOP, 'access-token-secret');
      throw new Error('expected rejection');
    } catch (error) {
      const text = `${String(error)} ${JSON.stringify(error)}`;
      expect(text).not.toContain('access-token-secret');
      expect(text).not.toContain('?token=');
      expect((error as PairingHttpError).code).toBe('timeout');
    }
  });

  it('honours AbortSignal by aborting the matching native request', async () => {
    const pending = new Promise<PairingLanNativeResponse>(() => undefined);
    const bridge = createBridge({ describe: vi.fn(() => pending) });
    const transport = createPairingHttpTransport(bridge)!;
    const controller = new AbortController();
    const request = transport.describe(DESKTOP, controller.signal);
    controller.abort();
    await expect(request).rejects.toMatchObject({ code: 'aborted' });
    expect(bridge.abort).toHaveBeenCalledWith({ requestId: expect.any(String) });
    const abortedInput = (bridge.abort as ReturnType<typeof vi.fn>).mock.calls[0]?.[0];
    const describeInput = bridge.describe.mock.calls[0]?.[0];
    expect(abortedInput.requestId).toBe(describeInput.requestId);
  });

  it('resolves the plugin from the Capacitor global and fails closed when absent', async () => {
    delete (globalThis as { Capacitor?: unknown }).Capacitor;
    expect(resolvePairingLanBridge()).toBeNull();
    expect(createPairingHttpTransport()).toBeNull();

    const plugin = createBridge();
    (globalThis as { Capacitor?: unknown }).Capacitor = {
      isNativePlatform: () => true,
      Plugins: { MobileLan: plugin },
    };
    expect(resolvePairingLanBridge()).toBe(plugin);
    expect(createPairingHttpTransport()).not.toBeNull();

    const permission = createPairingLocalNetworkPermissionRequester();
    expect(permission).not.toBeNull();
    await expect(permission!()).resolves.toEqual({ granted: true });
  });

  it('maps denied or throwing native permission requests to not granted', async () => {
    const denied = createPairingLocalNetworkPermissionRequester(
      createBridge({ requestLocalNetworkPermission: vi.fn(async () => ({ granted: false })) }),
    )!;
    await expect(denied()).resolves.toEqual({ granted: false });

    const failing = createPairingLocalNetworkPermissionRequester(
      createBridge({
        requestLocalNetworkPermission: vi.fn(async () => {
          throw new Error('native failure with secret');
        }),
      }),
    )!;
    await expect(failing()).resolves.toEqual({ granted: false });
  });
});

describe('C-a-3a scope split and fixed-purpose revoke', () => {
  it('splits token scope by spaces and rejects substring or partial grants', async () => {
    const partial = createPairingHttpTransport(
      createBridge({
        exchange: vi.fn(async () => ({
          status: 200,
          data: { ...TOKEN_RESPONSE, scope: 'orchestration:operate' },
        })),
      }),
    )!;
    await expect(partial.exchange(DESKTOP, 'pairing-credential-secret')).rejects.toMatchObject({
      code: 'invalid-response',
    });
    const sub = createPairingHttpTransport(
      createBridge({
        exchange: vi.fn(async () => ({
          status: 200,
          data: { ...TOKEN_RESPONSE, scope: 'orchestration:read:extra orchestration:operate' },
        })),
      }),
    )!;
    await expect(sub.exchange(DESKTOP, 'pairing-credential-secret')).rejects.toMatchObject({
      code: 'invalid-response',
    });
    const valid = createPairingHttpTransport(
      createBridge({
        exchange: vi.fn(async () => ({
          status: 200,
          data: { ...TOKEN_RESPONSE, scope: 'orchestration:operate orchestration:read' },
        })),
      }),
    )!;
    const token = await valid.exchange(DESKTOP, 'pairing-credential-secret');
    expect(token.scopes).toEqual(['orchestration:operate', 'orchestration:read']);
  });

  it('encodes only the fixed read+operate request set', () => {
    expect(() => encodePairingOAuthExchangeBody('cred', ['orchestration:read'])).toThrow(
      PairingHttpError,
    );
    expect(() =>
      encodePairingOAuthExchangeBody('cred', ['orchestration:read', 'access:write']),
    ).toThrow(PairingHttpError);
  });

  it('revokes only through the fixed-purpose bridge input without naming another client', async () => {
    const revokeSelf = vi.fn(async () => ({ status: 200, data: { revoked: true } }));
    const bridge = createBridge({ revokeSelf });
    const transport = createPairingHttpTransport(bridge)!;
    await expect(transport.revokeSelf!(DESKTOP, 'access-token-secret')).resolves.toBe(true);
    const input = revokeSelf.mock.calls[0]![0] as unknown as Record<string, unknown>;
    expect(input).toEqual({
      baseUrl: DESKTOP,
      accessToken: 'access-token-secret',
      requestId: expect.any(String),
      purpose: 'clients-revoke',
    });
    expect(input).not.toHaveProperty('sessionId');
    expect(input).not.toHaveProperty('clientId');

    const missing = createPairingHttpTransport(createBridge())!;
    await expect(missing.revokeSelf!(DESKTOP, 'access-token-secret')).rejects.toMatchObject({
      code: 'native-unavailable',
    });
  });
});
