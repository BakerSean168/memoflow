/**
 * Native T3 Code browser-session binding, storage, pairing URL helper, and
 * desktop/server remote revoke adapter (#1690 C-a-3c-3).
 *
 * Follows upstream T3 Code's native remote-access model directly:
 * - pairing URLs use `<origin>/pair#token=<credential>` (matching C-a-3c-1's
 *   `buildNativePairingUrl`), keeping the one-time credential in the URL hash
 *   fragment;
 * - no custom permission narrowing, plaintext transport restriction, or
 *   scan-free recovery after revocation is invented here;
 * - browser session bindings live under `memoflow.pairing.browser.v1.*`,
 *   strictly separated from legacy OAuth Bearer `memoflow.pairing.v2.*`
 *   records, and never store raw pairing credentials or access tokens;
 * - each `(serverOrigin, identityId, environmentId, profileId)` maps to a
 *   deterministic, bounded ASCII WebView profile id under `memoflow_t3_*`.
 */
import type { PairingBinding, PairingScope } from '@memoflow/app-vue/web-core';
import { getCapacitorGlobal, isCapacitorNative } from '../capacitor';
import {
  PAIRING_BROWSER_STORAGE_NAMESPACE,
  assertPairingScope,
  deserializeBrowserSessionRecord,
  isBrowserPairingStorageKey,
  normalizePairingOrigin,
  pairingBrowserScopeKey,
  serializeBrowserSessionRecord,
  type BrowserSessionBindingRecord,
} from '../pairing-session';
import {
  T3_WEBVIEW_PROFILE_NAME_PREFIX,
  isValidT3WebViewProfileId,
  normalizeT3WebViewOrigin,
} from './native-webview';

export const T3_BROWSER_PAIR_PATH = '/pair';

export class BrowserSessionStorageUnavailableError extends Error {
  constructor(message = 'native secure storage unavailable for browser session binding') {
    super(message);
    this.name = 'BrowserSessionStorageUnavailableError';
  }
}

export interface BrowserSessionStore {
  load(scope: PairingScope): Promise<BrowserSessionBindingRecord | null>;
  replace(scope: PairingScope, record: BrowserSessionBindingRecord): Promise<void>;
  clear(scope: PairingScope): Promise<void>;
  clearAll?(): Promise<void>;
}

/**
 * Secret-free projection shared with the WebView session controller and the
 * shell port (C-a-3c-4).
 */
export interface T3BrowserSessionSummary {
  readonly mode: 'browser-session';
  readonly baseUrl: string;
  readonly environmentId: string;
  readonly identityId: string;
  readonly profileId: string;
  readonly grantId: string;
  readonly profileName: string;
  readonly label?: string;
  readonly sessionId?: string;
  readonly authPolicy?: string;
  readonly pairedAt?: string;
  readonly expiresAt?: string;
  readonly lastConnectedAt?: string;
  readonly canRecover: boolean;
}

export type BrowserSessionCheckResult =
  | {
      readonly status: 'authenticated';
      readonly sessionId?: string;
      readonly expiresAt?: string;
      readonly authPolicy?: string;
    }
  | {
      readonly status: 'unauthenticated';
      readonly reason: 'revoked' | 'expired' | 'missing';
    }
  | {
      readonly status: 'unreachable';
    };

/**
 * Port mirroring C-a-3c-1's desktop pairing adapter / T3 Server session and
 * revocation endpoints.
 */
export interface BrowserSessionRemotePort {
  checkSession?(input: {
    readonly baseUrl: string;
    readonly sessionId?: string;
    readonly signal?: AbortSignal;
  }): Promise<BrowserSessionCheckResult>;
  revokeGrant?(input: {
    readonly baseUrl: string;
    readonly grantId: string;
    readonly signal?: AbortSignal;
  }): Promise<boolean>;
  revokeClientSession?(input: {
    readonly baseUrl: string;
    readonly sessionId: string;
    readonly signal?: AbortSignal;
  }): Promise<boolean>;
  revokeRemoteBrowserSessions?(input: {
    readonly baseUrl: string;
    readonly signal?: AbortSignal;
  }): Promise<{ readonly revoked: number; readonly failed: number }>;
}

export interface BrowserSessionRevokeTarget {
  readonly baseUrl: string;
  readonly grantId?: string;
  readonly sessionId?: string;
}

export type BrowserSessionRemoteRevokeOutcome = 'revoked' | 'pending' | 'not-needed';

/**
 * Normalize a paired desktop T3 origin using the exact same rules as the
 * independent Android WebView container (C-a-3c-2).
 */
export function normalizeT3BrowserOrigin(rawOrigin: unknown): string | null {
  return normalizeT3WebViewOrigin(rawOrigin);
}

/**
 * Build an upstream T3 native browser pairing URL (`/pair#token=<credential>`).
 * Mirrors C-a-3c-1's `buildNativePairingUrl`: allows plain `http:` and
 * `https:` origins without embedded credentials and adds no custom LAN or
 * plaintext restriction.
 */
export function buildNativeT3PairingUrl(origin: string, credential: string): string {
  const normalizedOrigin = normalizeT3BrowserOrigin(origin);
  if (!normalizedOrigin) {
    throw new TypeError('Pairing origin must be an http(s) URL without embedded credentials');
  }
  if (typeof credential !== 'string' || credential.trim().length === 0) {
    throw new TypeError('Pairing credential is required');
  }
  return `${normalizedOrigin}${T3_BROWSER_PAIR_PATH}#token=${encodeURIComponent(credential)}`;
}

function fnv1aHex(input: string, seed: number): string {
  let hash = seed >>> 0;
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

/**
 * Derive a deterministic, bounded ASCII WebView profile id for a paired
 * `(serverOrigin, identityId, environmentId, profileId)` tuple so each account
 * and desktop environment owns an isolated `memoflow_t3_*` partition.
 */
export function deriveT3BrowserProfileId(
  scope: PairingScope,
  binding?: Pick<PairingBinding, 'environmentId' | 'profileId'>,
): string {
  const valid = assertPairingScope(scope);
  const parts = [
    valid.serverOrigin,
    valid.identityId,
    binding?.environmentId ?? '',
    binding?.profileId ?? '',
  ];
  const material = parts.map((part) => `${part.length}:${part}`).join('|');
  const h1 = fnv1aHex(material, 0x811c9dc5);
  const h2 = fnv1aHex(material, 0x9e3779b1);
  const h3 = fnv1aHex(`${material}#${h1}`, 0x85ebca6b);
  const id = `b-${h1}${h2}${h3}`;
  if (!isValidT3WebViewProfileId(id)) {
    throw new Error('derived T3 browser WebView profileId is invalid');
  }
  return id;
}

/** Map a validated WebView profile id to its native Chromium partition name. */
export function deriveT3BrowserProfileName(profileId: string): string {
  if (!isValidT3WebViewProfileId(profileId)) {
    throw new TypeError('invalid T3 browser WebView profileId');
  }
  return `${T3_WEBVIEW_PROFILE_NAME_PREFIX}${profileId}`;
}

/** Extract the profile id suffix from a `memoflow_t3_*` partition name. */
export function profileIdFromBrowserProfileName(
  profileName: string | undefined,
): string | undefined {
  if (typeof profileName !== 'string' || !profileName.startsWith(T3_WEBVIEW_PROFILE_NAME_PREFIX)) {
    return undefined;
  }
  const suffix = profileName.slice(T3_WEBVIEW_PROFILE_NAME_PREFIX.length);
  return isValidT3WebViewProfileId(suffix) ? suffix : undefined;
}

/** True when a browser-session binding is explicitly expired or past `expiresAt`. */
export function isBrowserSessionExpired(
  record: BrowserSessionBindingRecord,
  now: number = Date.now(),
): boolean {
  if (record.kind === 'expired') return true;
  if (record.kind !== 'connected' || record.expiresAt === undefined) return false;
  const expiresAtMillis = Date.parse(record.expiresAt);
  return !Number.isFinite(expiresAtMillis) || expiresAtMillis <= now;
}

/**
 * Project a browser-session binding into a secret-free summary. Only a live,
 * non-expired `connected` binding sets `canRecover: true`.
 */
export function sanitizeBrowserSessionBinding(
  record: BrowserSessionBindingRecord,
  now: number = Date.now(),
): T3BrowserSessionSummary {
  const base: T3BrowserSessionSummary = {
    mode: 'browser-session',
    baseUrl: normalizePairingOrigin(record.baseUrl),
    environmentId: record.environmentId,
    identityId: record.identityId,
    profileId: record.profileId,
    grantId: record.grantId,
    profileName:
      record.profileName ?? `${T3_WEBVIEW_PROFILE_NAME_PREFIX}${record.profileId || 'default'}`,
    ...(record.label !== undefined ? { label: record.label } : {}),
    canRecover: record.kind === 'connected' && !isBrowserSessionExpired(record, now),
  };
  if (record.kind === 'connected') {
    return {
      ...base,
      pairedAt: record.pairedAt,
      ...(record.expiresAt !== undefined ? { expiresAt: record.expiresAt } : {}),
      ...(record.sessionId !== undefined ? { sessionId: record.sessionId } : {}),
      ...(record.authPolicy !== undefined ? { authPolicy: record.authPolicy } : {}),
      ...(record.lastConnectedAt !== undefined ? { lastConnectedAt: record.lastConnectedAt } : {}),
    };
  }
  if (record.kind === 'pending-revoke' && record.sessionId !== undefined) {
    return { ...base, sessionId: record.sessionId };
  }
  return base;
}

/**
 * Execute remote revocation through C-a-3c-1's pairing/session revoke surface.
 * Returns `'revoked'` only when the remote endpoint explicitly confirms `true`,
 * `'pending'` whenever remote revocation fails, is unreachable, or is absent,
 * and `'not-needed'` only when there is no remote sessionId or grantId to revoke.
 */
export async function resolveBrowserSessionRemoteRevoke(
  remote: BrowserSessionRemotePort | null | undefined,
  target: BrowserSessionRevokeTarget,
  signal?: AbortSignal,
): Promise<BrowserSessionRemoteRevokeOutcome> {
  const hasSessionId = typeof target.sessionId === 'string' && target.sessionId.trim().length > 0;
  const hasGrantId = typeof target.grantId === 'string' && target.grantId.trim().length > 0;
  if (!hasSessionId && !hasGrantId) return 'not-needed';
  if (!remote) return 'pending';

  let hasRemoteMethod = false;
  if (hasSessionId && typeof remote.revokeClientSession === 'function') {
    hasRemoteMethod = true;
    try {
      const revoked = await remote.revokeClientSession({
        baseUrl: target.baseUrl,
        sessionId: target.sessionId!,
        ...(signal ? { signal } : {}),
      });
      if (revoked === true) return 'revoked';
    } catch {
      // Fall through to grant revoke attempt or report pending.
    }
  }
  if (hasGrantId && typeof remote.revokeGrant === 'function') {
    hasRemoteMethod = true;
    try {
      const revoked = await remote.revokeGrant({
        baseUrl: target.baseUrl,
        grantId: target.grantId!,
        ...(signal ? { signal } : {}),
      });
      if (revoked === true) return 'revoked';
    } catch {
      // Report pending so the desktop revoke is retried on reconnect.
    }
  }
  void hasRemoteMethod;
  return 'pending';
}

function validateSerialized(record: BrowserSessionBindingRecord): string {
  const serialized = serializeBrowserSessionRecord(record);
  if (!deserializeBrowserSessionRecord(serialized)) {
    throw new Error('invalid browser session binding record');
  }
  return serialized;
}

/**
 * In-memory browser-session store for unit tests and plain web builds (never
 * persisted).
 */
export function createMemoryBrowserSessionStore(): BrowserSessionStore {
  const values = new Map<string, string>();
  return {
    async load(scope) {
      return deserializeBrowserSessionRecord(values.get(pairingBrowserScopeKey(scope)));
    },
    async replace(scope, record) {
      values.set(pairingBrowserScopeKey(scope), validateSerialized(record));
    },
    async clear(scope) {
      values.delete(pairingBrowserScopeKey(scope));
    },
    async clearAll() {
      values.clear();
    },
  };
}

interface SecureStoragePluginLike {
  get(options: { key: string }): Promise<{ value?: string }>;
  set(options: { key: string; value: string }): Promise<void>;
  remove(options: { key: string }): Promise<void>;
  keys?(): Promise<{ value?: string[] }>;
}

async function loadSecureStoragePlugin(): Promise<SecureStoragePluginLike | null> {
  const plugin = getCapacitorGlobal()?.Plugins?.SecureStoragePlugin as
    | SecureStoragePluginLike
    | undefined;
  return plugin &&
    typeof plugin.get === 'function' &&
    typeof plugin.set === 'function' &&
    typeof plugin.remove === 'function'
    ? plugin
    : null;
}

/**
 * Native secure store for browser-session bindings backed by
 * `capacitor-secure-storage-plugin` under `memoflow.pairing.browser.v1.*`.
 * Corrupt entries are cleared (fail closed) and reported as absent.
 */
export async function createCapacitorSecureBrowserSessionStore(): Promise<BrowserSessionStore> {
  const plugin = await loadSecureStoragePlugin();
  if (!plugin) {
    throw new BrowserSessionStorageUnavailableError(
      'native secure storage unavailable: install capacitor-secure-storage-plugin in the mobile build',
    );
  }

  async function removeKey(key: string): Promise<void> {
    try {
      await plugin!.remove({ key });
    } catch {
      // Already absent.
    }
  }

  return {
    async load(scope) {
      const key = pairingBrowserScopeKey(scope);
      try {
        const result = await plugin.get({ key });
        if (typeof result?.value === 'string' && result.value.length > 0) {
          const record = deserializeBrowserSessionRecord(result.value);
          if (!record) {
            await removeKey(key);
            return null;
          }
          return record;
        }
      } catch {
        await removeKey(key);
      }
      return null;
    },
    async replace(scope, record) {
      await plugin.set({
        key: pairingBrowserScopeKey(scope),
        value: validateSerialized(record),
      });
    },
    async clear(scope) {
      await removeKey(pairingBrowserScopeKey(scope));
    },
    async clearAll() {
      if (typeof plugin.keys !== 'function') return;
      let keys: string[] = [];
      try {
        keys = (await plugin.keys())?.value ?? [];
      } catch {
        keys = [];
      }
      for (const key of keys) {
        if (
          isBrowserPairingStorageKey(key) &&
          key.startsWith(`${PAIRING_BROWSER_STORAGE_NAMESPACE}.`)
        ) {
          await removeKey(key);
        }
      }
    },
  };
}

function createUnavailableBrowserSessionStore(): BrowserSessionStore {
  const fail = async (): Promise<never> => {
    throw new BrowserSessionStorageUnavailableError();
  };
  return {
    load: fail,
    replace: fail,
    clear: fail,
  };
}

/**
 * Resolve the browser-session store for this runtime: native secure storage in
 * Capacitor (fail closed when unavailable), in-memory on plain web.
 */
export async function createBrowserSessionStore(): Promise<BrowserSessionStore> {
  if (!isCapacitorNative()) return createMemoryBrowserSessionStore();
  try {
    return await createCapacitorSecureBrowserSessionStore();
  } catch {
    return createUnavailableBrowserSessionStore();
  }
}
