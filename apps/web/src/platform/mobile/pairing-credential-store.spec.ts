import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PAIRING_STORAGE_NAMESPACE_V1,
  beginPairingExchange,
  pairingScopeKey,
  pairingSecretFromInvite,
  serializePairingSecretRecord,
} from './pairing-session';
import {
  PairingStorageUnavailableError,
  createCapacitorSecurePairingSessionStore,
  createMemoryPairingSessionStore,
  createPairingSessionStore,
} from './pairing-credential-store';

const SERVER_A = 'https://memoflow-a.example.test';
const SERVER_B = 'https://memoflow-b.example.test';
const DESKTOP = 'http://192.168.1.20:4001';

const INVITE = {
  baseUrl: DESKTOP,
  environmentId: 'environment-a',
  identityId: 'identity-a',
  profileId: 'profile-a',
  grantId: 'grant-a',
  credential: 'pairing-credential-a',
  label: 'My Desktop',
  expiresAt: '2027-01-01T00:00:00.000Z',
};

const SCOPE_A_1 = { serverOrigin: SERVER_A, identityId: 'account-1' };
const SCOPE_A_2 = { serverOrigin: SERVER_A, identityId: 'account-2' };
const SCOPE_B_1 = { serverOrigin: SERVER_B, identityId: 'account-1' };

const sessionRecord = (scopeBase: string) => ({
  version: 2 as const,
  kind: 'session' as const,
  baseUrl: scopeBase,
  environmentId: 'environment-a',
  identityId: 'identity-a',
  profileId: 'profile-a',
  grantId: 'grant-a',
  label: 'My Desktop',
  accessToken: 'access-token-a',
  tokenType: 'Bearer' as const,
  scopes: ['desktop:pair'],
  sessionExpiresAt: '2027-01-02T00:00:00.000Z',
  sessionId: 'session-a',
});

function fakeSecureStorage(overrides: Record<string, unknown> = {}) {
  const values = new Map<string, string>();
  return {
    get: vi.fn(async ({ key }: { key: string }) => {
      if (!values.has(key)) throw new Error('Item with specified key does not exist.');
      return { value: values.get(key) };
    }),
    set: vi.fn(async ({ key, value }: { key: string; value: string }) => {
      values.set(key, value);
    }),
    remove: vi.fn(async ({ key }: { key: string }) => {
      values.delete(key);
    }),
    keys: vi.fn(async () => ({ value: [...values.keys()] })),
    values,
    ...overrides,
  };
}

function installNativePlugin(plugin: ReturnType<typeof fakeSecureStorage>) {
  (globalThis as { Capacitor?: unknown }).Capacitor = {
    isNativePlatform: () => true,
    Plugins: { SecureStoragePlugin: plugin },
  };
}

afterEach(() => {
  delete (globalThis as { Capacitor?: unknown }).Capacitor;
});

describe('memory pairing session store isolation and lifecycle', () => {
  it('isolates different servers with the same identity and different identities on one server', async () => {
    const store = createMemoryPairingSessionStore();
    await store.replace(SCOPE_A_1, pairingSecretFromInvite(INVITE));
    await store.replace(SCOPE_B_1, pairingSecretFromInvite({ ...INVITE, label: 'Other Server' }));
    await store.replace(SCOPE_A_2, pairingSecretFromInvite({ ...INVITE, label: 'Other Identity' }));

    expect(await store.load(SCOPE_A_1)).toMatchObject({ label: 'My Desktop' });
    expect(await store.load(SCOPE_B_1)).toMatchObject({ label: 'Other Server' });
    expect(await store.load(SCOPE_A_2)).toMatchObject({ label: 'Other Identity' });

    await store.clear(SCOPE_A_1);
    expect(await store.load(SCOPE_A_1)).toBeNull();
    expect(await store.load(SCOPE_B_1)).not.toBeNull();
    expect(await store.load(SCOPE_A_2)).not.toBeNull();
  });

  it('reloads and clears correctly when the desktop address differs from the MemoFlow server address', async () => {
    const store = createMemoryPairingSessionStore();
    expect(DESKTOP).not.toBe(SERVER_A);
    await store.replace(SCOPE_A_1, pairingSecretFromInvite(INVITE));

    const loaded = await store.load(SCOPE_A_1);
    expect(loaded).toMatchObject({ baseUrl: DESKTOP, kind: 'invite' });
    expect(await store.load(SCOPE_B_1)).toBeNull();

    await store.clear(SCOPE_A_1);
    expect(await store.load(SCOPE_A_1)).toBeNull();
  });

  it('replaces invite with session without leaving the old credential anywhere', async () => {
    const plugin = fakeSecureStorage();
    installNativePlugin(plugin);
    const store = await createCapacitorSecurePairingSessionStore();
    await store.replace(SCOPE_A_1, pairingSecretFromInvite(INVITE));
    await store.replace(SCOPE_A_1, sessionRecord(DESKTOP));

    const loaded = await store.load(SCOPE_A_1);
    expect(loaded).toMatchObject({ kind: 'session', accessToken: 'access-token-a' });
    expect(loaded && 'credential' in loaded).toBe(false);
    expect(plugin.values.get(pairingScopeKey(SCOPE_A_1))).not.toContain('pairing-credential-a');
  });

  it('persists exchange-pending without the credential so a restart cannot replay it', async () => {
    const plugin = fakeSecureStorage();
    installNativePlugin(plugin);
    const first = await createCapacitorSecurePairingSessionStore();
    const invite = pairingSecretFromInvite(INVITE);
    await first.replace(SCOPE_A_1, invite);
    await first.replace(SCOPE_A_1, beginPairingExchange(invite, '2026-12-23T00:00:00.000Z'));

    const restarted = await createCapacitorSecurePairingSessionStore();
    const loaded = await restarted.load(SCOPE_A_1);
    expect(loaded).toMatchObject({
      kind: 'exchange-pending',
      startedAt: '2026-12-23T00:00:00.000Z',
    });
    expect(loaded && 'credential' in loaded).toBe(false);
    expect(plugin.values.get(pairingScopeKey(SCOPE_A_1))).not.toContain('pairing-credential-a');
    expect(serializePairingSecretRecord(loaded!)).not.toContain('credential');
  });

  it('never writes pairing secrets to localStorage', async () => {
    const setItem = vi.spyOn(Storage.prototype, 'setItem');
    const store = createMemoryPairingSessionStore();
    await store.replace(SCOPE_A_1, pairingSecretFromInvite(INVITE));
    await store.load(SCOPE_A_1);
    await store.clear(SCOPE_A_1);
    expect(setItem).not.toHaveBeenCalled();
    setItem.mockRestore();
  });
});

describe('native pairing session store fail-closed behavior', () => {
  it('persists under the v2 scope key and clears only that scope', async () => {
    const plugin = fakeSecureStorage();
    installNativePlugin(plugin);
    const store = await createCapacitorSecurePairingSessionStore();
    await store.replace(SCOPE_A_1, pairingSecretFromInvite(INVITE));
    expect(plugin.set).toHaveBeenCalledWith({
      key: pairingScopeKey(SCOPE_A_1),
      value: expect.stringContaining('pairing-credential-a'),
    });
    expect(pairingScopeKey(SCOPE_A_1)).toMatch(/^memoflow\.pairing\.v2\./u);
    expect(plugin.set.mock.calls[0]?.[0]?.value).not.toContain('MFPAIR1:');

    await store.clear(SCOPE_A_1);
    expect(await store.load(SCOPE_A_1)).toBeNull();
  });

  it('clears corrupt v2 records and reports unpaired (fail closed)', async () => {
    const plugin = fakeSecureStorage();
    plugin.values.set(pairingScopeKey(SCOPE_A_1), '{"version":2,"kind":"invite"}');
    installNativePlugin(plugin);
    const store = await createCapacitorSecurePairingSessionStore();
    expect(await store.load(SCOPE_A_1)).toBeNull();
    expect(plugin.values.has(pairingScopeKey(SCOPE_A_1))).toBe(false);
  });

  it('stops on secure read failure and clears the entry', async () => {
    const plugin = fakeSecureStorage({
      get: vi.fn(async () => {
        throw new Error('decrypt failed');
      }),
    });
    installNativePlugin(plugin);
    const store = await createCapacitorSecurePairingSessionStore();
    await expect(store.load(SCOPE_A_1)).resolves.toBeNull();
    expect(plugin.remove).toHaveBeenCalledWith({ key: pairingScopeKey(SCOPE_A_1) });
  });

  it('rejects writes when secure storage set fails', async () => {
    const plugin = fakeSecureStorage({
      set: vi.fn(async () => {
        throw new Error('keystore write failed');
      }),
    });
    installNativePlugin(plugin);
    const store = await createCapacitorSecurePairingSessionStore();
    await expect(store.replace(SCOPE_A_1, pairingSecretFromInvite(INVITE))).rejects.toThrow(
      /keystore write failed/u,
    );
  });

  it('throws when the native secure storage plugin is missing', async () => {
    (globalThis as { Capacitor?: unknown }).Capacitor = { isNativePlatform: () => true };
    await expect(createCapacitorSecurePairingSessionStore()).rejects.toThrow(
      PairingStorageUnavailableError,
    );
  });

  it('fails closed instead of falling back to memory on the native lane', async () => {
    (globalThis as { Capacitor?: unknown }).Capacitor = { isNativePlatform: () => true };
    const store = await createPairingSessionStore();
    await expect(store.replace(SCOPE_A_1, pairingSecretFromInvite(INVITE))).rejects.toThrow(
      PairingStorageUnavailableError,
    );
    await expect(store.load(SCOPE_A_1)).rejects.toThrow(PairingStorageUnavailableError);
    const second = await createPairingSessionStore();
    await expect(second.load(SCOPE_A_1)).rejects.toThrow(PairingStorageUnavailableError);
  });

  it('uses the non-persistent memory store on the plain web lane', async () => {
    (globalThis as { Capacitor?: unknown }).Capacitor = { isNativePlatform: () => false };
    const store = await createPairingSessionStore();
    await store.replace(SCOPE_A_1, pairingSecretFromInvite(INVITE));
    expect(await store.load(SCOPE_A_1)).not.toBeNull();
    const second = await createPairingSessionStore();
    expect(await second.load(SCOPE_A_1)).toBeNull();
  });
});

describe('legacy v1 native records', () => {
  function legacyRecord(baseUrl: string) {
    return {
      version: 1,
      baseUrl,
      environmentId: 'environment-a',
      identityId: 'identity-a',
      profileId: 'profile-a',
      grantId: 'grant-a',
      credential: 'pairing-credential-a',
      label: 'Legacy Desktop',
      expiresAt: '2027-01-01T00:00:00.000Z',
    };
  }

  function legacyKey(origin: string, profile: string) {
    return `${PAIRING_STORAGE_NAMESPACE_V1}.${encodeURIComponent(origin)}.${encodeURIComponent(profile)}`;
  }

  it('migrates a v1 record only when its address explicitly matches the current MemoFlow server', async () => {
    const plugin = fakeSecureStorage();
    const oldKey = legacyKey(SERVER_A, 'account-1');
    plugin.values.set(oldKey, JSON.stringify(legacyRecord(SERVER_A)));
    installNativePlugin(plugin);
    const store = await createCapacitorSecurePairingSessionStore({
      now: () => Date.parse('2026-12-23T00:00:00.000Z'),
    });

    const loaded = await store.load(SCOPE_A_1);
    expect(loaded).toMatchObject({
      version: 2,
      kind: 'invite',
      credential: 'pairing-credential-a',
    });
    expect(plugin.values.has(oldKey)).toBe(false);
    expect(plugin.values.has(pairingScopeKey(SCOPE_A_1))).toBe(true);
  });

  it('refuses to migrate an ambiguous v1 record and leaves it untouched for re-pairing', async () => {
    const plugin = fakeSecureStorage();
    const oldKey = legacyKey(DESKTOP, 'account-1');
    plugin.values.set(oldKey, JSON.stringify(legacyRecord(DESKTOP)));
    installNativePlugin(plugin);
    const store = await createCapacitorSecurePairingSessionStore({
      now: () => Date.parse('2026-12-23T00:00:00.000Z'),
    });

    expect(await store.load(SCOPE_A_1)).toBeNull();
    expect(plugin.values.has(oldKey)).toBe(true);
    expect(plugin.values.has(pairingScopeKey(SCOPE_A_1))).toBe(false);
  });

  it('filters legacy entries by the current account identity', async () => {
    const plugin = fakeSecureStorage();
    const otherAccountKey = legacyKey(SERVER_A, 'account-2');
    plugin.values.set(otherAccountKey, JSON.stringify(legacyRecord(SERVER_A)));
    installNativePlugin(plugin);
    const store = await createCapacitorSecurePairingSessionStore();

    expect(await store.load(SCOPE_A_1)).toBeNull();
    expect(plugin.values.has(otherAccountKey)).toBe(true);
    expect(await store.load(SCOPE_A_2)).not.toBeNull();
  });

  it('does not enumerate legacy records when the plugin lacks keys()', async () => {
    const plugin = fakeSecureStorage();
    delete (plugin as { keys?: unknown }).keys;
    const oldKey = legacyKey(SERVER_A, 'account-1');
    plugin.values.set(oldKey, JSON.stringify(legacyRecord(SERVER_A)));
    installNativePlugin(plugin);
    const store = await createCapacitorSecurePairingSessionStore();

    expect(await store.load(SCOPE_A_1)).toBeNull();
    expect(plugin.values.has(oldKey)).toBe(true);
  });
});
