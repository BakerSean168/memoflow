/**
 * Structured T3 approval notification target types, strict parsing, binding
 * comparison, upstream thread-path construction, expiry checks and bounded
 * delivery-time registration (#1690 C-a-3c-5).
 *
 * Security & upstream alignment boundaries:
 * - accepts ONLY structured `kind: 't3-approval'` objects with bounded ASCII
 *   identifiers; NEVER infers thread/environment from notification title, body,
 *   or arbitrary deep-link URLs;
 * - upstream T3 Code routes a thread at `/{environmentId}/{threadId}`
 *   (`_chat.$environmentId.$threadId.tsx`); no standalone approval-card URL is
 *   promised or invented;
 * - target snapshots store only minimal binding hints from the trusted pairing
 *   summary — never cookies, credentials, access tokens, URL fragments or full
 *   session copies;
 * - delivery-time registry is bounded, identity-scoped, and supports an
 *   optional lightweight persistence adapter for cold-start recovery.
 */
import type { PairingScope } from '@memoflow/app-vue/web-core';
import { getCapacitorGlobal, isCapacitorNative } from '../capacitor';
import { normalizeT3BrowserOrigin, type T3BrowserSessionSummary } from './browser-session';

export const T3_APPROVAL_NOTIFICATION_TARGET_KIND = 't3-approval' as const;
export const T3_APPROVAL_NAVIGATION_INTENT_ROUTE = 't3-approval' as const;
export const T3_APPROVAL_TARGET_STORAGE_KEY = 'memoflow.t3.approval-targets.v1';

const SAFE_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/u;
const MAX_REGISTRY_ENTRIES = 200;

export interface T3ApprovalNotificationTarget {
  readonly kind: typeof T3_APPROVAL_NOTIFICATION_TARGET_KIND;
  readonly notificationId: string;
  readonly identityId: string;
  readonly environmentId: string;
  readonly threadId: string;
  readonly requestId: string;
  readonly grantId: string;
  /** Optional MemoFlow pairing server origin hint for cross-origin guard. */
  readonly serverOrigin?: string;
  /** Optional paired desktop T3 origin hint (never carries path/query/hash). */
  readonly baseUrl?: string;
  /** Optional paired profile id hint from the trusted session summary. */
  readonly profileId?: string;
  /** Optional ISO expiry timestamp; expired targets are refused cleanly. */
  readonly expiresAt?: string;
}

export interface T3ApprovalBindingContext {
  readonly scope: PairingScope | null;
  readonly session: T3BrowserSessionSummary | null;
}

export type T3ApprovalTargetValidationFailureReason =
  | 'expired'
  | 'missing-identity'
  | 'identity-mismatch'
  | 'unpaired'
  | 'session-unrecoverable'
  | 'origin-mismatch'
  | 'environment-mismatch'
  | 'profile-mismatch'
  | 'grant-mismatch';

export type T3ApprovalTargetValidationResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: T3ApprovalTargetValidationFailureReason };

export interface T3ApprovalTargetStorageAdapter {
  load():
    | Promise<readonly T3ApprovalNotificationTarget[]>
    | readonly T3ApprovalNotificationTarget[];
  save(targets: readonly T3ApprovalNotificationTarget[]): Promise<void> | void;
}

export interface T3ApprovalNotificationTargetRegistry {
  register(target: T3ApprovalNotificationTarget): void;
  get(identityId: string, notificationId: string): T3ApprovalNotificationTarget | null;
  delete(identityId: string, notificationId: string): void;
  clearForIdentity(identityId?: string): void;
  pruneExpired(now?: number): number;
  hydrate(): Promise<void>;
  size(): number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Bounded, traversal-free identifier guard shared by environment, thread,
 * request, grant, profile, notification and identity ids.
 */
export function isValidT3ApprovalIdentifier(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (value === '.' || value === '..') return false;
  return SAFE_ID_PATTERN.test(value);
}

function normalizeOptionalExpiry(value: unknown): string | undefined | null {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString();
}

function normalizeOptionalOrigin(value: unknown): string | undefined | null {
  if (value === undefined || value === null || value === '') return undefined;
  const normalized = normalizeT3BrowserOrigin(value);
  return normalized ?? null;
}

function normalizeOptionalProfileId(value: unknown): string | undefined | null {
  if (value === undefined || value === null || value === '') return undefined;
  return isValidT3ApprovalIdentifier(value) ? value : null;
}

/**
 * Parse a strict structured approval notification target. Returns `null` for
 * any missing/malformed field, unknown kind, URL-like identifier, or invalid
 * optional binding hint. Never inspects titles, bodies or deep-link strings.
 */
export function parseT3ApprovalNotificationTarget(
  raw: unknown,
): T3ApprovalNotificationTarget | null {
  if (!isRecord(raw)) return null;
  if (raw.kind !== T3_APPROVAL_NOTIFICATION_TARGET_KIND) return null;

  const notificationId = raw.notificationId;
  const identityId = raw.identityId;
  const environmentId = raw.environmentId;
  const threadId = raw.threadId;
  const requestId = raw.requestId;
  const grantId = raw.grantId;

  if (
    !isValidT3ApprovalIdentifier(notificationId) ||
    !isValidT3ApprovalIdentifier(identityId) ||
    !isValidT3ApprovalIdentifier(environmentId) ||
    !isValidT3ApprovalIdentifier(threadId) ||
    !isValidT3ApprovalIdentifier(requestId) ||
    !isValidT3ApprovalIdentifier(grantId)
  ) {
    return null;
  }

  const serverOrigin = normalizeOptionalOrigin(raw.serverOrigin);
  const baseUrl = normalizeOptionalOrigin(raw.baseUrl);
  const profileId = normalizeOptionalProfileId(raw.profileId);
  const expiresAt = normalizeOptionalExpiry(raw.expiresAt);
  if (serverOrigin === null || baseUrl === null || profileId === null || expiresAt === null) {
    return null;
  }

  return {
    kind: T3_APPROVAL_NOTIFICATION_TARGET_KIND,
    notificationId,
    identityId,
    environmentId,
    threadId,
    requestId,
    grantId,
    ...(serverOrigin !== undefined ? { serverOrigin } : {}),
    ...(baseUrl !== undefined ? { baseUrl } : {}),
    ...(profileId !== undefined ? { profileId } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
  };
}

/**
 * Extract a trusted structured approval target from a MemoFlow notification
 * object. Reads ONLY structured fields (`metadata.data` or structured
 * `navigationIntent` with `route === 't3-approval'`). NEVER inspects `title`,
 * `content`, `body` or arbitrary URLs/deep links.
 */
export function extractT3ApprovalNotificationTargetFromNotification(
  notification: unknown,
  fallbackIdentityId?: string | null,
): T3ApprovalNotificationTarget | null {
  if (!isRecord(notification)) return null;
  const notificationId =
    typeof notification.id === 'string' && notification.id.trim().length > 0
      ? notification.id.trim()
      : undefined;
  const identityId =
    typeof notification.identityId === 'string' && notification.identityId.trim().length > 0
      ? notification.identityId.trim()
      : typeof fallbackIdentityId === 'string' && fallbackIdentityId.trim().length > 0
        ? fallbackIdentityId.trim()
        : undefined;

  const metadata = isRecord(notification.metadata) ? notification.metadata : null;
  const metadataData = metadata && isRecord(metadata.data) ? metadata.data : null;
  if (metadataData && metadataData.kind === T3_APPROVAL_NOTIFICATION_TARGET_KIND) {
    const parsed = parseT3ApprovalNotificationTarget({
      ...metadataData,
      notificationId: metadataData.notificationId ?? notificationId,
      identityId: metadataData.identityId ?? identityId,
    });
    if (parsed) return parsed;
  }

  const intent = isRecord(notification.navigationIntent) ? notification.navigationIntent : null;
  if (intent && intent.route === T3_APPROVAL_NAVIGATION_INTENT_ROUTE && isRecord(intent.params)) {
    const params = intent.params;
    const parsed = parseT3ApprovalNotificationTarget({
      kind: T3_APPROVAL_NOTIFICATION_TARGET_KIND,
      notificationId: params.notificationId ?? notificationId,
      identityId: params.identityId ?? identityId,
      environmentId: params.environmentId,
      threadId: params.threadId,
      requestId: params.requestId,
      grantId: params.grantId,
      ...(params.serverOrigin !== undefined ? { serverOrigin: params.serverOrigin } : {}),
      ...(params.baseUrl !== undefined ? { baseUrl: params.baseUrl } : {}),
      ...(params.profileId !== undefined ? { profileId: params.profileId } : {}),
      ...(params.expiresAt !== undefined ? { expiresAt: params.expiresAt } : {}),
    });
    if (parsed) return parsed;
  }

  return null;
}

/** True when a target carries an invalid or elapsed `expiresAt` timestamp. */
export function isT3ApprovalTargetExpired(
  target: Pick<T3ApprovalNotificationTarget, 'expiresAt'>,
  now: number = Date.now(),
): boolean {
  if (target.expiresAt === undefined) return false;
  const ms = Date.parse(target.expiresAt);
  return !Number.isFinite(ms) || ms <= now;
}

/**
 * Construct the frozen upstream T3 thread route path `/{environmentId}/{threadId}`.
 * Returns `null` if either identifier fails strict validation.
 */
export function buildT3ThreadPath(environmentId: string, threadId: string): string | null {
  if (!isValidT3ApprovalIdentifier(environmentId) || !isValidT3ApprovalIdentifier(threadId)) {
    return null;
  }
  return `/${encodeURIComponent(environmentId)}/${encodeURIComponent(threadId)}`;
}

/**
 * Construct the full thread URL from the current paired session origin and
 * validated `{ environmentId, threadId }`. Never trusts an external URL.
 */
export function buildT3ThreadUrl(
  baseUrl: string,
  target: Pick<T3ApprovalNotificationTarget, 'environmentId' | 'threadId'>,
): string | null {
  const origin = normalizeT3BrowserOrigin(baseUrl);
  if (!origin) return null;
  const path = buildT3ThreadPath(target.environmentId, target.threadId);
  if (!path) return null;
  return `${origin}${path}`;
}

/**
 * Verify that an approval target matches the active MemoFlow scope, trusted
 * pairing summary (origin / environment / profile / grant) and expiry window.
 */
export function validateT3ApprovalTargetBinding(
  target: T3ApprovalNotificationTarget,
  context: T3ApprovalBindingContext,
  now: number = Date.now(),
): T3ApprovalTargetValidationResult {
  if (isT3ApprovalTargetExpired(target, now)) {
    return { ok: false, reason: 'expired' };
  }
  if (!context.scope || !context.scope.identityId) {
    return { ok: false, reason: 'missing-identity' };
  }
  if (target.identityId !== context.scope.identityId) {
    return { ok: false, reason: 'identity-mismatch' };
  }
  if (target.serverOrigin !== undefined) {
    const expectedServerOrigin = normalizeT3BrowserOrigin(context.scope.serverOrigin);
    if (!expectedServerOrigin || expectedServerOrigin !== target.serverOrigin) {
      return { ok: false, reason: 'origin-mismatch' };
    }
  }
  const session = context.session;
  if (!session) {
    return { ok: false, reason: 'unpaired' };
  }
  if (!session.canRecover) {
    return { ok: false, reason: 'session-unrecoverable' };
  }
  const sessionOrigin = normalizeT3BrowserOrigin(session.baseUrl);
  if (!sessionOrigin) {
    return { ok: false, reason: 'origin-mismatch' };
  }
  if (target.baseUrl !== undefined && target.baseUrl !== sessionOrigin) {
    return { ok: false, reason: 'origin-mismatch' };
  }
  if (target.environmentId !== session.environmentId) {
    return { ok: false, reason: 'environment-mismatch' };
  }
  if (target.profileId !== undefined && target.profileId !== session.profileId) {
    return { ok: false, reason: 'profile-mismatch' };
  }
  if (target.grantId !== session.grantId) {
    return { ok: false, reason: 'grant-mismatch' };
  }
  return { ok: true };
}

function registryKey(identityId: string, notificationId: string): string {
  return `${identityId}\u0000${notificationId}`;
}

export interface CreateT3ApprovalTargetRegistryOptions {
  readonly storage?: T3ApprovalTargetStorageAdapter;
  readonly maxEntries?: number;
  readonly now?: () => number;
}

/**
 * Bounded, identity-scoped registry mapping `(identityId, notificationId)` to
 * sanitized `T3ApprovalNotificationTarget` records. Supports optional storage
 * hydration/persistence for cold-start recovery without copying full sessions.
 */
export function createT3ApprovalNotificationTargetRegistry(
  options: CreateT3ApprovalTargetRegistryOptions = {},
): T3ApprovalNotificationTargetRegistry {
  const maxEntries = Math.max(1, options.maxEntries ?? MAX_REGISTRY_ENTRIES);
  const now = options.now ?? Date.now;
  const entries = new Map<string, T3ApprovalNotificationTarget>();

  const persist = (): void => {
    if (!options.storage) return;
    try {
      void Promise.resolve(options.storage.save([...entries.values()])).catch(() => undefined);
    } catch {
      // Persistence failures stay non-fatal; in-memory lookup remains valid.
    }
  };

  const evictIfNeeded = (): void => {
    while (entries.size > maxEntries) {
      const oldest = entries.keys().next().value;
      if (oldest === undefined) break;
      entries.delete(oldest);
    }
  };

  return {
    register(target) {
      const parsed = parseT3ApprovalNotificationTarget(target);
      if (!parsed) return;
      if (isT3ApprovalTargetExpired(parsed, now())) return;
      const key = registryKey(parsed.identityId, parsed.notificationId);
      entries.delete(key);
      entries.set(key, parsed);
      evictIfNeeded();
      persist();
    },
    get(identityId, notificationId) {
      if (
        !isValidT3ApprovalIdentifier(identityId) ||
        !isValidT3ApprovalIdentifier(notificationId)
      ) {
        return null;
      }
      const key = registryKey(identityId, notificationId);
      const entry = entries.get(key);
      if (!entry) return null;
      if (isT3ApprovalTargetExpired(entry, now())) {
        entries.delete(key);
        persist();
        return null;
      }
      return entry;
    },
    delete(identityId, notificationId) {
      const key = registryKey(identityId, notificationId);
      if (entries.delete(key)) persist();
    },
    clearForIdentity(identityId) {
      if (identityId === undefined) {
        if (entries.size === 0) return;
        entries.clear();
        persist();
        return;
      }
      const prefix = `${identityId}\u0000`;
      let changed = false;
      for (const key of [...entries.keys()]) {
        if (key.startsWith(prefix)) {
          entries.delete(key);
          changed = true;
        }
      }
      if (changed) persist();
    },
    pruneExpired(timestamp = now()) {
      let removed = 0;
      for (const [key, entry] of [...entries.entries()]) {
        if (isT3ApprovalTargetExpired(entry, timestamp)) {
          entries.delete(key);
          removed += 1;
        }
      }
      if (removed > 0) persist();
      return removed;
    },
    async hydrate() {
      if (!options.storage) return;
      let loaded: readonly T3ApprovalNotificationTarget[];
      try {
        loaded = await options.storage.load();
      } catch {
        return;
      }
      if (!Array.isArray(loaded)) return;
      const timestamp = now();
      let changed = false;
      for (const raw of loaded) {
        const parsed = parseT3ApprovalNotificationTarget(raw);
        if (!parsed || isT3ApprovalTargetExpired(parsed, timestamp)) {
          changed = true;
          continue;
        }
        const key = registryKey(parsed.identityId, parsed.notificationId);
        if (!entries.has(key)) {
          entries.set(key, parsed);
        }
      }
      evictIfNeeded();
      if (changed) persist();
    },
    size: () => entries.size,
  };
}

interface SecureStorageLike {
  get(options: { key: string }): Promise<{ value?: string }>;
  set(options: { key: string; value: string }): Promise<void>;
  remove(options: { key: string }): Promise<void>;
}

/**
 * Cold-start storage adapter backed by the native `SecureStoragePlugin` when
 * available. Stores ONLY sanitized `T3ApprovalNotificationTarget` entries —
 * never credentials, cookies, URL fragments, titles, or session copies.
 */
export function createSecureApprovalTargetStorage(): T3ApprovalTargetStorageAdapter | undefined {
  if (!isCapacitorNative()) return undefined;
  const plugin = getCapacitorGlobal()?.Plugins?.SecureStoragePlugin as
    | SecureStorageLike
    | undefined;
  if (
    !plugin ||
    typeof plugin.get !== 'function' ||
    typeof plugin.set !== 'function' ||
    typeof plugin.remove !== 'function'
  ) {
    return undefined;
  }
  return {
    async load() {
      try {
        const result = await plugin.get({ key: T3_APPROVAL_TARGET_STORAGE_KEY });
        if (typeof result?.value !== 'string' || result.value.length === 0) return [];
        const parsed: unknown = JSON.parse(result.value);
        if (!Array.isArray(parsed)) return [];
        return parsed
          .map((item) => parseT3ApprovalNotificationTarget(item))
          .filter((item): item is T3ApprovalNotificationTarget => item !== null);
      } catch {
        return [];
      }
    },
    async save(targets) {
      try {
        if (targets.length === 0) {
          await plugin.remove({ key: T3_APPROVAL_TARGET_STORAGE_KEY });
          return;
        }
        await plugin.set({
          key: T3_APPROVAL_TARGET_STORAGE_KEY,
          value: JSON.stringify(targets),
        });
      } catch {
        // Best-effort persistence; in-memory registry keeps working.
      }
    },
  };
}
