/**
 * Mobile pairing session storage (#1690 B2-b2-1).
 *
 * Reuses `capacitor-secure-storage-plugin` (same secret store as the session
 * token) and locates pairing records by `PairingScope { serverOrigin, identityId }`.
 * Primary key: `memoflow.pairing.v2.<encoded-server-origin>.<encoded-identity>`.
 * The desktop origin/profile/environment identifiers live inside the record
 * binding, so a desktop address that differs from the MemoFlow server address
 * still reloads and clears correctly.
 *
 * On the native shell, missing secure storage stops real handshakes with an
 * explicit error — it never silently degrades to memory. The plain web lane
 * keeps the non-persistent in-memory store for unit tests/development.
 */
import type {
  MobilePairingSessionStore,
  PairingSecretRecord,
  PairingScope,
} from '@memoflow/app-vue/web-core';
import { getCapacitorGlobal, isCapacitorNative } from './capacitor';
import { getWebRuntime } from './runtime';
import {
  deserializeLegacyPairingCredential,
  deserializePairingSecretRecord,
  isLegacyPairingStorageKey,
  migrateLegacyPairingCredential,
  pairingScopeKey,
  pairingSecretFromInvite,
  resolvePairingScope,
  serializePairingSecretRecord,
} from './pairing-session';

export interface SecureStoragePluginApi {
  get(options: { key: string }): Promise<{ value?: string }>;
  set(options: { key: string; value: string }): Promise<void>;
  remove(options: { key: string }): Promise<void>;
  keys?(): Promise<{ value?: string[] }>;
}

export class PairingStorageUnavailableError extends Error {
  constructor(message = 'native secure storage unavailable for pairing session') {
    super(message);
    this.name = 'PairingStorageUnavailableError';
  }
}

export interface PairingSessionStoreOptions {
  readonly now?: () => number;
}

export interface PairingSessionStore extends MobilePairingSessionStore {
  clearAll?(): Promise<void>;
}

function validateSerialized(record: PairingSecretRecord): string {
  const serialized = serializePairingSecretRecord(record);
  if (!deserializePairingSecretRecord(serialized)) {
    throw new Error('invalid pairing session record');
  }
  return serialized;
}

/**
 * In-memory store for the plain web lane and unit tests (never persisted).
 * 纯网页与单测使用的内存存储（不持久化）。
 */
export function createMemoryPairingSessionStore(): PairingSessionStore {
  const values = new Map<string, string>();
  return {
    async load(scope) {
      return deserializePairingSecretRecord(values.get(pairingScopeKey(scope)));
    },
    async replace(scope, record) {
      values.set(pairingScopeKey(scope), validateSerialized(record));
    },
    async clear(scope) {
      values.delete(pairingScopeKey(scope));
    },
    async clearAll() {
      values.clear();
    },
  };
}

async function loadSecureStoragePlugin(): Promise<SecureStoragePluginApi | null> {
  const plugin = getCapacitorGlobal()?.Plugins?.SecureStoragePlugin as
    | SecureStoragePluginApi
    | undefined;
  return plugin &&
    typeof plugin.get === 'function' &&
    typeof plugin.set === 'function' &&
    typeof plugin.remove === 'function'
    ? plugin
    : null;
}

/**
 * Native secure store backed by `capacitor-secure-storage-plugin`.
 * - A corrupt v2 entry is cleared (fail closed) and reported as absent.
 * - Legacy v1 entries are enumerated only when `keys()` is supported and only
 *   migrated when ownership of the current MemoFlow server is proved.
 */
export async function createCapacitorSecurePairingSessionStore(
  options: PairingSessionStoreOptions = {},
): Promise<PairingSessionStore> {
  const plugin = await loadSecureStoragePlugin();
  if (!plugin) {
    throw new PairingStorageUnavailableError(
      'native secure storage unavailable: install capacitor-secure-storage-plugin in the mobile build',
    );
  }
  const now = options.now ?? Date.now;

  async function enumerateKeys(): Promise<string[]> {
    if (typeof plugin!.keys !== 'function') return [];
    try {
      return (await plugin!.keys())?.value ?? [];
    } catch {
      return [];
    }
  }

  async function enumerateLegacyKeys(): Promise<string[]> {
    return (await enumerateKeys()).filter((key) => isLegacyPairingStorageKey(key));
  }

  async function removeKey(key: string): Promise<void> {
    try {
      await plugin!.remove({ key });
    } catch {
      // Already absent.
    }
  }

  async function migrateLegacy(scope: PairingScope): Promise<PairingSecretRecord | null> {
    for (const legacyKey of await enumerateLegacyKeys()) {
      let raw: string | undefined;
      try {
        raw = (await plugin!.get({ key: legacyKey }))?.value;
      } catch {
        continue;
      }
      const legacy = deserializeLegacyPairingCredential(raw);
      if (!legacy) continue;
      const outcome = migrateLegacyPairingCredential({
        legacyKey,
        legacy,
        scope,
        now: now(),
      });
      if (outcome.status === 'migrated') {
        await plugin!.set({
          key: pairingScopeKey(scope),
          value: serializePairingSecretRecord(outcome.record),
        });
        await removeKey(legacyKey);
        return outcome.record;
      }
      // `needs-repair`: leave the ambiguous legacy entry untouched and return
      // null so the guide page shows the re-pair prompt. Never guess a server.
    }
    return null;
  }

  const store: PairingSessionStore = {
    async load(scope) {
      const key = pairingScopeKey(scope);
      try {
        const result = await plugin.get({ key });
        if (typeof result?.value === 'string' && result.value.length > 0) {
          const record = deserializePairingSecretRecord(result.value);
          if (!record) {
            await removeKey(key);
          } else {
            return record;
          }
        }
      } catch {
        // Decrypt failure / missing entry: clear and fall through to legacy
        // migration (fail closed, never return a secret).
        await removeKey(key);
      }
      return migrateLegacy(scope);
    },
    async replace(scope, record) {
      await plugin.set({
        key: pairingScopeKey(scope),
        value: validateSerialized(record),
      });
    },
    async clear(scope) {
      await removeKey(pairingScopeKey(scope));
      // Remove any explicitly matching legacy entry for this scope so the old
      // namespace does not linger after the v2 path has landed.
      for (const legacyKey of await enumerateLegacyKeys()) {
        let raw: string | undefined;
        try {
          raw = (await plugin.get({ key: legacyKey }))?.value;
        } catch {
          continue;
        }
        const legacy = deserializeLegacyPairingCredential(raw);
        if (!legacy) continue;
        const outcome = migrateLegacyPairingCredential({
          legacyKey,
          legacy,
          scope,
          now: now(),
        });
        if (outcome.status !== 'none') await removeKey(legacyKey);
      }
    },
    async clearAll() {
      for (const key of await enumerateKeys()) {
        if (isLegacyPairingStorageKey(key) || key.startsWith('memoflow.pairing.v2.')) {
          await removeKey(key);
        }
      }
    },
  };
  return store;
}

function createUnavailablePairingSessionStore(): PairingSessionStore {
  const fail = async (): Promise<never> => {
    throw new PairingStorageUnavailableError();
  };
  return {
    load: fail,
    replace: fail,
    clear: fail,
  };
}

/**
 * Resolve the pairing session store for this runtime: native secure storage in
 * the Capacitor shell (fail closed when unavailable), in-memory on plain web.
 * 按运行环境解析存储：Capacitor 壳走原生安全存储且不可用时停止握手，网页端仅内存。
 */
export async function createPairingSessionStore(
  options: PairingSessionStoreOptions = {},
): Promise<PairingSessionStore> {
  if (!isCapacitorNative()) return createMemoryPairingSessionStore();
  try {
    return await createCapacitorSecurePairingSessionStore(options);
  } catch {
    return createUnavailablePairingSessionStore();
  }
}

function currentServerOrigin(): string {
  const runtimeOrigin = getWebRuntime().authBaseUrl;
  if (typeof runtimeOrigin === 'string' && runtimeOrigin.length > 0) return runtimeOrigin;
  try {
    return typeof window !== 'undefined' ? window.location.origin : '';
  } catch {
    return '';
  }
}

/**
 * Host port consumed by the web bootstrap: session store API plus the legacy
 * `save(invite, profile)` input used by the existing deep-link controller.
 * That legacy input resolves the MemoFlow server origin from the current
 * runtime (never the desktop address) and rejects unresolved `default`
 * identities so real handshakes cannot start before login settles.
 */
export function createWebPairingCredentialStore(): PairingSessionStore & {
  save(invite: Parameters<typeof pairingSecretFromInvite>[0], profile?: string): Promise<void>;
} {
  let resolved: Promise<PairingSessionStore> | null = null;
  const resolve = (): Promise<PairingSessionStore> => {
    resolved ??= createPairingSessionStore();
    return resolved;
  };
  return {
    async load(scope) {
      return (await resolve()).load(scope);
    },
    async replace(scope, record) {
      await (await resolve()).replace(scope, record);
    },
    async clear(scope) {
      await (await resolve()).clear(scope);
    },
    async save(invite, profile) {
      const scope = resolvePairingScope({
        serverOrigin: currentServerOrigin(),
        identityId: profile,
      });
      if (!scope) {
        throw new Error('pairing identity unresolved: wait for a stable signed-in account');
      }
      await (await resolve()).replace(scope, pairingSecretFromInvite(invite));
    },
    async clearAll() {
      await (await resolve()).clearAll?.();
    },
  };
}
