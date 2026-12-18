/**
 * Native secure token storage for the bundled client (#1687, M1-A).
 *
 * Session tokens MUST persist in Android Keystore-backed storage via
 * `capacitor-secure-storage-plugin`, never in plaintext localStorage. Keys are
 * namespaced by server + profile so switching servers/accounts never reuses a
 * token. A decrypt failure or unreadable value clears the token and forces the
 * login screen; we fail closed rather than fall back to plaintext.
 */
import { getCapacitorGlobal, isCapacitorNative } from './capacitor';

export interface TokenStore {
  load(): Promise<string | null>;
  save(token: string): Promise<void>;
  clear(): Promise<void>;
}

interface SecureStoragePluginApi {
  get(options: { key: string }): Promise<{ value?: string }>;
  set(options: { key: string; value: string }): Promise<void>;
  remove(options: { key: string }): Promise<void>;
}

/** Namespace key by server + profile -> isolated across servers/accounts. */
export function tokenKeyFor(baseUrl: string, profile = 'default'): string {
  return `memoflow.token.${encodeURIComponent(baseUrl)}.${profile}`;
}

/** In-memory store for the plain web lane and unit tests (never persisted). */
export function createMemoryTokenStore(initial: string | null = null): TokenStore {
  let value = initial;
  return {
    async load() {
      return value;
    },
    async save(token) {
      value = token;
    },
    async clear() {
      value = null;
    },
  };
}

async function loadSecureStoragePlugin(): Promise<SecureStoragePluginApi | null> {
  // Prefer the native bridge Capacitor already exposes; fall back to the plugin
  // module. A non-literal specifier keeps the plugin out of the plain web
  // bundle while still resolving it inside the Capacitor WebView.
  const bridged = getCapacitorGlobal()?.Plugins?.SecureStorage as
    | SecureStoragePluginApi
    | undefined;
  if (bridged && typeof bridged.get === 'function') return bridged;
  try {
    const specifier = 'capacitor-secure-storage-plugin';
    const mod = (await import(/* @vite-ignore */ specifier)) as {
      SecureStoragePlugin?: SecureStoragePluginApi;
    };
    return mod.SecureStoragePlugin ?? null;
  } catch {
    return null;
  }
}

export async function createCapacitorSecureTokenStore(key: string): Promise<TokenStore> {
  const plugin = await loadSecureStoragePlugin();
  if (!plugin) {
    throw new Error(
      'native secure storage unavailable: install capacitor-secure-storage-plugin in the mobile build',
    );
  }

  const store: TokenStore = {
    async load() {
      try {
        const result = await plugin.get({ key });
        return typeof result?.value === 'string' && result.value ? result.value : null;
      } catch {
        // Decrypt failure / missing entry: clear and force re-login (fail closed).
        await store.clear().catch(() => undefined);
        return null;
      }
    },
    async save(token) {
      await plugin.set({ key, value: token });
    },
    async clear() {
      try {
        await plugin.remove({ key });
      } catch {
        // Already absent.
      }
    },
  };
  return store;
}

export async function createTokenStore(baseUrl: string, profile = 'default'): Promise<TokenStore> {
  if (!isCapacitorNative()) return createMemoryTokenStore();
  return createCapacitorSecureTokenStore(tokenKeyFor(baseUrl, profile));
}
