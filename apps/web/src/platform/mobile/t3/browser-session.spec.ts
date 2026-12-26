import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PairingScope } from '@memoflow/app-vue/web-core';
import {
  PAIRING_BROWSER_STORAGE_NAMESPACE,
  beginBrowserSessionPairing,
  pairingBrowserScopeKey,
  type BrowserSessionBindingRecord,
} from '../pairing-session';
import { isValidT3WebViewProfileId, T3_WEBVIEW_PROFILE_NAME_PREFIX } from './native-webview';
import {
  BrowserSessionStorageUnavailableError,
  buildNativeT3PairingUrl,
  createBrowserSessionStore,
  createCapacitorSecureBrowserSessionStore,
  createMemoryBrowserSessionStore,
  deriveT3BrowserProfileId,
  deriveT3BrowserProfileName,
  isBrowserSessionExpired,
  profileIdFromBrowserProfileName,
  resolveBrowserSessionRemoteRevoke,
  sanitizeBrowserSessionBinding,
} from './browser-session';

const SCOPE_A: PairingScope = {
  serverOrigin: 'https://memoflow-a.example.test',
  identityId: 'account-1',
};
const SCOPE_B: PairingScope = {
  serverOrigin: 'https://memoflow-a.example.test',
  identityId: 'account-2',
};

const BINDING = {
  baseUrl: 'http://192.168.1.20:4001',
  environmentId: 'env-a',
  identityId: 'desktop-id-a',
  profileId: 'profile-a',
  grantId: 'grant-a',
  label: 'Desktop A',
};

afterEach(() => {
  delete (globalThis as { Capacitor?: unknown }).Capacitor;
});

describe('buildNativeT3PairingUrl', () => {
  it('formats upstream /pair#token=<encoded> for http and https origins without custom restrictions', () => {
    expect(buildNativeT3PairingUrl('http://192.168.1.20:4001', 'tok/en+1=2')).toBe(
      'http://192.168.1.20:4001/pair#token=tok%2Fen%2B1%3D2',
    );
    expect(buildNativeT3PairingUrl('https://desktop.tail.ts.net:443', 'secret')).toBe(
      'https://desktop.tail.ts.net/pair#token=secret',
    );
  });

  it('rejects non-http(s) origins, embedded credentials, paths and empty tokens', () => {
    expect(() => buildNativeT3PairingUrl('javascript:alert(1)', 'x')).toThrow(TypeError);
    expect(() => buildNativeT3PairingUrl('http://user:pass@192.168.1.20:4001', 'x')).toThrow(
      TypeError,
    );
    expect(() => buildNativeT3PairingUrl('http://192.168.1.20:4001/sub', 'x')).toThrow(TypeError);
    expect(() => buildNativeT3PairingUrl('http://192.168.1.20:4001', '   ')).toThrow(TypeError);
  });
});

describe('isolated browser WebView profile id derivation', () => {
  it('produces deterministic, valid, isolated ASCII profile ids per identity and environment', () => {
    const idA = deriveT3BrowserProfileId(SCOPE_A, BINDING);
    const idA2 = deriveT3BrowserProfileId(SCOPE_A, BINDING);
    const idB = deriveT3BrowserProfileId(SCOPE_B, BINDING);
    const idEnvB = deriveT3BrowserProfileId(SCOPE_A, { ...BINDING, environmentId: 'env-b' });

    expect(idA).toBe(idA2);
    expect(isValidT3WebViewProfileId(idA)).toBe(true);
    expect(idA).not.toBe('default');
    expect(idA).not.toBe(idB);
    expect(idA).not.toBe(idEnvB);

    const name = deriveT3BrowserProfileName(idA);
    expect(name).toBe(`${T3_WEBVIEW_PROFILE_NAME_PREFIX}${idA}`);
    expect(profileIdFromBrowserProfileName(name)).toBe(idA);
    expect(profileIdFromBrowserProfileName('Default')).toBeUndefined();
  });
});

describe('browser session expiry and summary projection', () => {
  it('marks only live non-expired connected records as recoverable', () => {
    const now = Date.parse('2026-12-26T00:00:00.000Z');
    const profileName = deriveT3BrowserProfileName(deriveT3BrowserProfileId(SCOPE_A, BINDING));

    const live: BrowserSessionBindingRecord = {
      version: 1,
      mode: 'browser-session',
      kind: 'connected',
      ...BINDING,
      profileName,
      pairedAt: '2026-12-25T00:00:00.000Z',
      expiresAt: '2027-01-01T00:00:00.000Z',
      sessionId: 'sess-1',
    };
    expect(isBrowserSessionExpired(live, now)).toBe(false);
    expect(sanitizeBrowserSessionBinding(live, now)).toMatchObject({
      mode: 'browser-session',
      profileName,
      sessionId: 'sess-1',
      canRecover: true,
    });

    const expired: BrowserSessionBindingRecord = {
      ...live,
      expiresAt: '2026-12-25T23:59:59.000Z',
    };
    expect(isBrowserSessionExpired(expired, now)).toBe(true);
    expect(sanitizeBrowserSessionBinding(expired, now).canRecover).toBe(false);

    const pending = beginBrowserSessionPairing({ ...BINDING, profileName });
    expect(sanitizeBrowserSessionBinding(pending, now).canRecover).toBe(false);

    const revoked: BrowserSessionBindingRecord = {
      version: 1,
      mode: 'browser-session',
      kind: 'revoked',
      ...BINDING,
      reason: 'user-revoked',
      revokedAt: '2026-12-26T00:00:00.000Z',
      profileName,
    };
    expect(sanitizeBrowserSessionBinding(revoked, now).canRecover).toBe(false);
  });
});

describe('resolveBrowserSessionRemoteRevoke', () => {
  it('prefers client session revoke, falls back to grant revoke, and reports pending when offline', async () => {
    const revokeClientSession = vi.fn(async () => true);
    const revokeGrant = vi.fn(async () => false);
    expect(
      await resolveBrowserSessionRemoteRevoke(
        { revokeClientSession, revokeGrant },
        { baseUrl: BINDING.baseUrl, sessionId: 'sess-1', grantId: 'grant-a' },
      ),
    ).toBe('revoked');
    expect(revokeClientSession).toHaveBeenCalledTimes(1);
    expect(revokeGrant).not.toHaveBeenCalled();

    // When client session revoke fails/throws, grant revoke can still confirm.
    expect(
      await resolveBrowserSessionRemoteRevoke(
        {
          revokeClientSession: vi.fn(async () => {
            throw new Error('offline');
          }),
          revokeGrant: vi.fn(async () => true),
        },
        { baseUrl: BINDING.baseUrl, sessionId: 'sess-1', grantId: 'grant-a' },
      ),
    ).toBe('revoked');

    // Both failing -> pending (never falsely report revoked).
    expect(
      await resolveBrowserSessionRemoteRevoke(
        {
          revokeClientSession: vi.fn(async () => false),
          revokeGrant: vi.fn(async () => {
            throw new Error('timeout');
          }),
        },
        { baseUrl: BINDING.baseUrl, sessionId: 'sess-1', grantId: 'grant-a' },
      ),
    ).toBe('pending');

    // No remote port -> pending; no ids -> not-needed.
    expect(
      await resolveBrowserSessionRemoteRevoke(null, {
        baseUrl: BINDING.baseUrl,
        grantId: 'grant-a',
      }),
    ).toBe('pending');
    expect(await resolveBrowserSessionRemoteRevoke(null, { baseUrl: BINDING.baseUrl })).toBe(
      'not-needed',
    );
  });
});

describe('browser session stores', () => {
  it('isolates scopes in memory store', async () => {
    const store = createMemoryBrowserSessionStore();
    const record = beginBrowserSessionPairing({
      ...BINDING,
      profileName: `${T3_WEBVIEW_PROFILE_NAME_PREFIX}p1`,
    });
    await store.replace(SCOPE_A, record);
    expect(await store.load(SCOPE_A)).toEqual(record);
    expect(await store.load(SCOPE_B)).toBeNull();
    await store.clear(SCOPE_A);
    expect(await store.load(SCOPE_A)).toBeNull();
  });

  it('uses Capacitor secure storage when native and clears only browser-namespace keys', async () => {
    const values = new Map<string, string>([
      ['memoflow.pairing.v2.legacy', '{"version":2}'],
      [pairingBrowserScopeKey(SCOPE_A), 'not-valid-json'],
    ]);
    const plugin = {
      get: vi.fn(async ({ key }: { key: string }) => {
        if (!values.has(key)) throw new Error('missing');
        return { value: values.get(key) };
      }),
      set: vi.fn(async ({ key, value }: { key: string; value: string }) => {
        values.set(key, value);
      }),
      remove: vi.fn(async ({ key }: { key: string }) => {
        values.delete(key);
      }),
      keys: vi.fn(async () => ({ value: [...values.keys()] })),
    };
    (globalThis as { Capacitor?: unknown }).Capacitor = {
      isNativePlatform: () => true,
      Plugins: { SecureStoragePlugin: plugin },
    };

    const store = await createCapacitorSecureBrowserSessionStore();
    // Corrupt entry is removed and reported as absent (fail closed).
    expect(await store.load(SCOPE_A)).toBeNull();
    expect(values.has(pairingBrowserScopeKey(SCOPE_A))).toBe(false);

    const record = beginBrowserSessionPairing({
      ...BINDING,
      profileName: `${T3_WEBVIEW_PROFILE_NAME_PREFIX}p1`,
    });
    await store.replace(SCOPE_A, record);
    expect(
      pairingBrowserScopeKey(SCOPE_A).startsWith(`${PAIRING_BROWSER_STORAGE_NAMESPACE}.`),
    ).toBe(true);
    expect(await store.load(SCOPE_A)).toEqual(record);

    await store.clearAll?.();
    expect(values.has(pairingBrowserScopeKey(SCOPE_A))).toBe(false);
    expect(values.has('memoflow.pairing.v2.legacy')).toBe(true);
  });

  it('fails closed when native secure storage is unavailable', async () => {
    (globalThis as { Capacitor?: unknown }).Capacitor = {
      isNativePlatform: () => true,
      Plugins: {},
    };
    const store = await createBrowserSessionStore();
    await expect(store.load(SCOPE_A)).rejects.toBeInstanceOf(BrowserSessionStorageUnavailableError);
  });
});
