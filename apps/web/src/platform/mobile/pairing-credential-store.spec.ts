import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PAIRING_STORAGE_NAMESPACE,
  createCapacitorSecurePairingCredentialStore,
  createMemoryPairingCredentialStore,
  createPairingCredentialStore,
  pairingCredentialKey,
  type PairingCredentialRecord,
} from './pairing-credential-store';

const SERVER_A = 'http://192.168.1.20:4001';
const SERVER_B = 'https://other.example.test';

function record(overrides: Partial<PairingCredentialRecord> = {}): PairingCredentialRecord {
  return {
    version: 1,
    baseUrl: SERVER_A,
    environmentId: 'environment-a',
    identityId: 'identity-a',
    profileId: 'profile-a',
    grantId: 'grant-a',
    credential: 'pairing-credential-a',
    label: 'My Desktop',
    expiresAt: '2027-01-01T00:00:00.000Z',
    ...overrides,
  };
}

afterEach(() => {
  delete (globalThis as { Capacitor?: unknown }).Capacitor;
});

describe('pairing credential key isolation', () => {
  it('namespaces by server origin and profile', () => {
    expect(pairingCredentialKey(`${SERVER_A}/`, 'default')).toBe(
      pairingCredentialKey(SERVER_A, 'default'),
    );
    expect(pairingCredentialKey(SERVER_A, 'default')).not.toBe(
      pairingCredentialKey(SERVER_B, 'default'),
    );
    expect(pairingCredentialKey(SERVER_A, 'default')).not.toBe(
      pairingCredentialKey(SERVER_A, 'work'),
    );
    expect(pairingCredentialKey(SERVER_A, 'default')).toContain(PAIRING_STORAGE_NAMESPACE);
  });
});

describe('in-memory pairing credential store', () => {
  it('saves, loads and clears a record per server + profile', async () => {
    const store = createMemoryPairingCredentialStore();
    await store.save(record());
    await store.save(
      record({ profileId: 'profile-b', credential: 'pairing-credential-b' }),
      'work',
    );

    expect(await store.load(SERVER_A)).toEqual(record());
    expect(await store.load(SERVER_A, 'work')).toEqual(
      record({ profileId: 'profile-b', credential: 'pairing-credential-b' }),
    );
    // Another server or profile never sees this pairing.
    expect(await store.load(SERVER_B)).toBeNull();
    expect(await store.load(SERVER_A, 'other')).toBeNull();

    await store.clear(SERVER_A);
    expect(await store.load(SERVER_A)).toBeNull();
    // Clearing one scope keeps the other.
    expect(await store.load(SERVER_A, 'work')).not.toBeNull();

    await store.clearAll();
    expect(await store.load(SERVER_A, 'work')).toBeNull();
  });

  it('normalizes trailing slashes so the same origin shares one key', async () => {
    const store = createMemoryPairingCredentialStore();
    await store.save(record({ baseUrl: `${SERVER_A}/` }));
    expect(await store.load(SERVER_A)).toEqual(record({ baseUrl: SERVER_A }));
  });

  it('never touches localStorage', async () => {
    const setItem = vi.spyOn(Storage.prototype, 'setItem');
    const store = createMemoryPairingCredentialStore();
    await store.save(record());
    await store.load(SERVER_A);
    await store.clear(SERVER_A);
    expect(setItem).not.toHaveBeenCalled();
    setItem.mockRestore();
  });

  it('returns null for corrupt or incomplete stored JSON (fail closed)', async () => {
    const store = createMemoryPairingCredentialStore();
    // Drive the internal map through a minimal fake plugin bridge instead.
    const plugin = fakeSecureStorage();
    await plugin.set({
      key: pairingCredentialKey(SERVER_A, 'default'),
      value: '{"version":1,"baseUrl":"http://x.test"}',
    });
    (globalThis as { Capacitor?: unknown }).Capacitor = {
      isNativePlatform: () => true,
      Plugins: { SecureStoragePlugin: plugin },
    };
    const native = await createCapacitorSecurePairingCredentialStore();
    expect(await native.load(SERVER_A)).toBeNull();
    expect(plugin.remove).toHaveBeenCalledWith({
      key: pairingCredentialKey(SERVER_A, 'default'),
    });
    // Memory store never stores arbitrary text, only serialized records.
    await store.save(record());
    expect(await store.load(SERVER_A)).toEqual(record());
  });
});

function fakeSecureStorage(overrides: Record<string, unknown> = {}) {
  const values = new Map<string, string>();
  return {
    get: vi.fn(async ({ key }: { key: string }) => ({ value: values.get(key) })),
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

describe('native pairing credential store', () => {
  it('persists only the pairing record under the isolated key and loads it back', async () => {
    const plugin = fakeSecureStorage();
    (globalThis as { Capacitor?: unknown }).Capacitor = {
      isNativePlatform: () => true,
      Plugins: { SecureStoragePlugin: plugin },
    };
    const store = await createCapacitorSecurePairingCredentialStore();
    await store.save(record());
    expect(plugin.set).toHaveBeenCalledWith({
      key: pairingCredentialKey(SERVER_A),
      value: expect.stringContaining('pairing-credential-a'),
    });
    // The raw invite prefix never reaches secure storage — only the record JSON.
    expect(plugin.set.mock.calls[0]?.[0]?.value).not.toContain('MFPAIR1:');

    expect(await store.load(SERVER_A)).toEqual(record());
    expect(await store.load(SERVER_B)).toBeNull();

    await store.clear(SERVER_A);
    expect(await store.load(SERVER_A)).toBeNull();
  });

  it('clears the entry and reports unpaired when secure read fails (decrypt failure)', async () => {
    const plugin = fakeSecureStorage({
      get: vi.fn(async () => {
        throw new Error('decrypt failed');
      }),
    });
    (globalThis as { Capacitor?: unknown }).Capacitor = {
      isNativePlatform: () => true,
      Plugins: { SecureStoragePlugin: plugin },
    };
    const store = await createCapacitorSecurePairingCredentialStore();
    await expect(store.load(SERVER_A)).resolves.toBeNull();
    expect(plugin.remove).toHaveBeenCalledWith({ key: pairingCredentialKey(SERVER_A) });
  });

  it('throws when the native secure storage plugin is unavailable', async () => {
    (globalThis as { Capacitor?: unknown }).Capacitor = { isNativePlatform: () => true };
    await expect(createCapacitorSecurePairingCredentialStore()).rejects.toThrow(
      /secure storage unavailable/u,
    );
  });

  it('clearAll removes only pairing entries and leaves other secure keys untouched', async () => {
    const plugin = fakeSecureStorage();
    plugin.values.set(pairingCredentialKey(SERVER_A), JSON.stringify(record()));
    plugin.values.set(pairingCredentialKey(SERVER_B, 'work'), JSON.stringify(record()));
    plugin.values.set('memoflow.token.some-server.default', 'session-token');
    (globalThis as { Capacitor?: unknown }).Capacitor = {
      isNativePlatform: () => true,
      Plugins: { SecureStoragePlugin: plugin },
    };
    const store = await createCapacitorSecurePairingCredentialStore();
    await store.clearAll();
    expect(plugin.values.has(pairingCredentialKey(SERVER_A))).toBe(false);
    expect(plugin.values.has(pairingCredentialKey(SERVER_B, 'work'))).toBe(false);
    expect(plugin.values.get('memoflow.token.some-server.default')).toBe('session-token');
  });

  it('uses the non-persistent memory store on the plain web lane', async () => {
    (globalThis as { Capacitor?: unknown }).Capacitor = { isNativePlatform: () => false };
    const store = await createPairingCredentialStore();
    await store.save(record());
    expect(await store.load(SERVER_A)).toEqual(record());
    // A fresh store on the web lane starts empty: nothing persisted.
    const second = await createPairingCredentialStore();
    expect(await second.load(SERVER_A)).toBeNull();
  });

  it('falls back to memory when native plugin lookup fails at boot', async () => {
    (globalThis as { Capacitor?: unknown }).Capacitor = { isNativePlatform: () => true };
    const store = await createPairingCredentialStore();
    await store.save(record());
    expect(await store.load(SERVER_A)).toEqual(record());
  });
});
