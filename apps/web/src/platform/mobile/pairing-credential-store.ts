/**
 * Mobile pairing credential storage (#1690 B2-b).
 *
 * A pairing credential is a secret issued by the desktop desktop pairing
 * backend (B2-a1) and must only live in the native secure store
 * (`capacitor-secure-storage-plugin`, Android Keystore-backed), mirroring the
 * session token store. Keys are isolated by server origin + profile so
 * switching servers or accounts never reuses another server's pairing.
 *
 * Nothing in this module writes to localStorage, logs credentials or stores
 * them in ordinary persisted state. The raw invite string is never persisted;
 * only the minimal fields needed for the future handshake are kept.
 *
 * Browsers without the native plugin use an in-memory store that is explicitly
 * non-persistent (re-pair after reload), never a plaintext fallback.
 */
import { getCapacitorGlobal, isCapacitorNative } from './capacitor';

export interface PairingCredentialRecord {
  readonly version: 1;
  readonly baseUrl: string;
  readonly environmentId: string;
  readonly identityId: string;
  readonly profileId: string;
  readonly grantId: string;
  readonly credential: string;
  readonly label?: string;
  readonly expiresAt: string;
}

/** Matches the shape returned by the strict pairing invite parser. */
export interface PairingInviteLike {
  readonly baseUrl: string;
  readonly environmentId: string;
  readonly identityId: string;
  readonly profileId: string;
  readonly grantId: string;
  readonly credential: string;
  readonly label?: string;
  readonly expiresAt: string;
}

/** Build the stored record from a validated invite (never stores the raw code). */
export function pairingRecordFromInvite(invite: PairingInviteLike): PairingCredentialRecord {
  return {
    version: 1,
    baseUrl: normalizeBaseUrl(invite.baseUrl),
    environmentId: invite.environmentId,
    identityId: invite.identityId,
    profileId: invite.profileId,
    grantId: invite.grantId,
    credential: invite.credential,
    ...(invite.label !== undefined ? { label: invite.label } : {}),
    expiresAt: invite.expiresAt,
  };
}

export interface PairingCredentialStore {
  load(baseUrl: string, profile?: string): Promise<PairingCredentialRecord | null>;
  save(record: PairingCredentialRecord, profile?: string): Promise<void>;
  clear(baseUrl: string, profile?: string): Promise<void>;
  clearAll(): Promise<void>;
}

interface SecureStoragePluginApi {
  get(options: { key: string }): Promise<{ value?: string }>;
  set(options: { key: string; value: string }): Promise<void>;
  remove(options: { key: string }): Promise<void>;
  keys?(): Promise<{ value?: string[] }>;
}

export const PAIRING_STORAGE_NAMESPACE = 'memoflow.pairing';

function normalizeBaseUrl(baseUrl: string): string {
  try {
    return new URL(baseUrl).origin;
  } catch {
    return baseUrl.trim().replace(/\/+$/u, '');
  }
}

/** Namespace key by server origin + profile -> isolated across servers/accounts. */
export function pairingCredentialKey(baseUrl: string, profile = 'default'): string {
  return `${PAIRING_STORAGE_NAMESPACE}.${encodeURIComponent(normalizeBaseUrl(baseUrl))}.${encodeURIComponent(profile)}`;
}

function serialize(record: PairingCredentialRecord): string {
  return JSON.stringify({
    version: record.version,
    baseUrl: normalizeBaseUrl(record.baseUrl),
    environmentId: record.environmentId,
    identityId: record.identityId,
    profileId: record.profileId,
    grantId: record.grantId,
    credential: record.credential,
    ...(record.label !== undefined ? { label: record.label } : {}),
    expiresAt: record.expiresAt,
  });
}

function deserialize(raw: string | null | undefined): PairingCredentialRecord | null {
  if (typeof raw !== 'string' || raw.length === 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const value = parsed as Record<string, unknown>;
  if (value.version !== 1) return null;
  for (const field of [
    'baseUrl',
    'environmentId',
    'identityId',
    'profileId',
    'grantId',
    'credential',
    'expiresAt',
  ] as const) {
    if (typeof value[field] !== 'string' || (value[field] as string).length === 0) return null;
  }
  if (value.label !== undefined && (typeof value.label !== 'string' || value.label.length === 0)) {
    return null;
  }
  return {
    version: 1,
    baseUrl: normalizeBaseUrl(value.baseUrl as string),
    environmentId: value.environmentId as string,
    identityId: value.identityId as string,
    profileId: value.profileId as string,
    grantId: value.grantId as string,
    credential: value.credential as string,
    ...(value.label !== undefined ? { label: value.label as string } : {}),
    expiresAt: value.expiresAt as string,
  };
}

/**
 * In-memory store for the plain web lane and unit tests (never persisted).
 * 纯网页与单测使用的内存存储（不持久化）。
 */
export function createMemoryPairingCredentialStore(): PairingCredentialStore {
  const values = new Map<string, string>();
  return {
    async load(baseUrl, profile = 'default') {
      return deserialize(values.get(pairingCredentialKey(baseUrl, profile)));
    },
    async save(record, profile = 'default') {
      values.set(pairingCredentialKey(record.baseUrl, profile), serialize(record));
    },
    async clear(baseUrl, profile = 'default') {
      values.delete(pairingCredentialKey(baseUrl, profile));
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
  return plugin && typeof plugin.get === 'function' ? plugin : null;
}

/**
 * Native secure store backed by `capacitor-secure-storage-plugin`. A corrupt or
 * undecryptable entry is cleared (fail closed) and reported as absent.
 * 原生安全存储；损坏或无法解密的条目按缺失处理并清除（fail closed）。
 */
export async function createCapacitorSecurePairingCredentialStore(): Promise<PairingCredentialStore> {
  const plugin = await loadSecureStoragePlugin();
  if (!plugin) {
    throw new Error(
      'native secure storage unavailable: install capacitor-secure-storage-plugin in the mobile build',
    );
  }
  const store: PairingCredentialStore = {
    async load(baseUrl, profile = 'default') {
      const key = pairingCredentialKey(baseUrl, profile);
      try {
        const result = await plugin.get({ key });
        const record = deserialize(result?.value);
        if (result?.value && !record) await store.clear(baseUrl, profile).catch(() => undefined);
        return record;
      } catch {
        // Decrypt failure / missing entry: clear and report as unpaired.
        await store.clear(baseUrl, profile).catch(() => undefined);
        return null;
      }
    },
    async save(record, profile = 'default') {
      await plugin.set({
        key: pairingCredentialKey(record.baseUrl, profile),
        value: serialize(record),
      });
    },
    async clear(baseUrl, profile = 'default') {
      try {
        await plugin.remove({ key: pairingCredentialKey(baseUrl, profile) });
      } catch {
        // Already absent.
      }
    },
    async clearAll() {
      if (typeof plugin.keys === 'function') {
        try {
          const keys = (await plugin.keys())?.value ?? [];
          for (const key of keys) {
            if (key.startsWith(`${PAIRING_STORAGE_NAMESPACE}.`)) {
              await plugin.remove({ key }).catch(() => undefined);
            }
          }
        } catch {
          // Best effort; individual clears remain available.
        }
      }
    },
  };
  return store;
}

/**
 * Resolve the pairing store for this runtime: native secure storage in the
 * Capacitor shell, in-memory (never persisted) on the plain web lane.
 * 按运行环境解析存储：Capacitor 壳走原生安全存储，网页端仅内存。
 */
export async function createPairingCredentialStore(): Promise<PairingCredentialStore> {
  if (!isCapacitorNative()) return createMemoryPairingCredentialStore();
  try {
    return await createCapacitorSecurePairingCredentialStore();
  } catch {
    // Boot must not crash without the native plugin; fall back to memory.
    return createMemoryPairingCredentialStore();
  }
}

/**
 * Synchronous host port for the guide page: resolves the runtime store on first
 * use and normalizes invite-like save input to the stored record shape.
 * 引导页宿主端口：首次使用时解析存储实现，并把邀请输入规范化为记录。
 */
export function createWebPairingCredentialStore(): Omit<PairingCredentialStore, 'save'> & {
  save(record: PairingInviteLike, profile?: string): Promise<void>;
} {
  let resolved: Promise<PairingCredentialStore> | null = null;
  const resolve = (): Promise<PairingCredentialStore> => {
    resolved ??= createPairingCredentialStore();
    return resolved;
  };
  return {
    async load(baseUrl, profile = 'default') {
      return (await resolve()).load(baseUrl, profile);
    },
    async save(record, profile = 'default') {
      await (await resolve()).save(pairingRecordFromInvite(record), profile);
    },
    async clear(baseUrl, profile = 'default') {
      await (await resolve()).clear(baseUrl, profile);
    },
    async clearAll() {
      await (await resolve()).clearAll();
    },
  };
}
