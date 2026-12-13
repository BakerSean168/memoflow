/**
 * Cloud avatar conflict planning (Issue #859).
 *
 * Server time is the only authority: last write to reach the server wins, and
 * clients never merge. A local edit that has not reached the server yet
 * (`pending`) always retries first so a stale cloud copy cannot erase it.
 */

import type { CloudAvatarScope } from '@memoflow/account-contracts';

export interface CloudAvatarSyncState {
  /** Server timestamp of the last avatar this device uploaded or downloaded. */
  lastSyncedAt: number | null;
  /** True while a local edit still needs to be pushed. */
  pending: boolean;
  /**
   * Monotonic local-edit counter (audit zone 7 finding 05). Each local save
   * bumps it; an upload receipt may only clear `pending` for the revision it
   * actually pushed, so a second edit made while the first upload was in
   * flight is never eaten by the first receipt.
   */
  pendingRevision: number;
  /**
   * Epoch milliseconds of the last cloud-newer download that replaced a local
   * avatar. Kept until the user dismisses it or a later upload succeeds.
   */
  lastAlignedAt: number | null;
}

export type CloudAvatarSyncAction = 'none' | 'upload' | 'download';

export interface CloudAvatarSyncPlanInput extends CloudAvatarSyncState {
  /** Only cloud-bound accounts participate; local accounts always opt out. */
  isCloudAccount: boolean;
  /** Timestamp reported by `GET /accounts/me/avatar/meta`. */
  serverUpdatedAt: number | null;
}

export function planCloudAvatarSync(input: CloudAvatarSyncPlanInput): CloudAvatarSyncAction {
  if (!input.isCloudAccount) return 'none';
  if (input.pending) return 'upload';
  if (input.serverUpdatedAt === null) return 'none';
  if (input.lastSyncedAt === null || input.serverUpdatedAt > input.lastSyncedAt) {
    return 'download';
  }
  return 'none';
}

export interface CloudAvatarSyncStateStore {
  /** Persisted state for one cloud account, or null when the account never synced. */
  read(scope: CloudAvatarScope): Promise<CloudAvatarSyncState | null>;
  /** Persist the full state; the caller owns revision monotonicity. */
  write(scope: CloudAvatarScope, state: CloudAvatarSyncState): Promise<void>;
}

export const EMPTY_CLOUD_AVATAR_SYNC_STATE: CloudAvatarSyncState = {
  lastSyncedAt: null,
  pending: false,
  pendingRevision: 0,
  lastAlignedAt: null,
};

const SYNC_STORAGE_PREFIX = 'memoflow:account-avatar-sync:';

function storageKey(accountKey: string): string {
  return `${SYNC_STORAGE_PREFIX}${accountKey}`;
}

/**
 * Browser persistence for hosts without a Profile database (web shell). Desktop
 * keeps the same state in the Profile database so the offline-change guard can
 * read it after a restart.
 */
export function createBrowserCloudAvatarSyncStore(
  storage: Pick<Storage, 'getItem' | 'setItem'> | null = typeof localStorage === 'undefined'
    ? null
    : localStorage,
): CloudAvatarSyncStateStore {
  return {
    async read({ accountKey }) {
      if (!storage) return null;
      try {
        const raw = storage.getItem(storageKey(accountKey));
        if (!raw) return null;
        const parsed = JSON.parse(raw) as Partial<CloudAvatarSyncState>;
        const lastAlignedAt =
          typeof parsed.lastAlignedAt === 'number' ? parsed.lastAlignedAt : null;
        return {
          lastSyncedAt: typeof parsed.lastSyncedAt === 'number' ? parsed.lastSyncedAt : null,
          pending: parsed.pending === true,
          pendingRevision: typeof parsed.pendingRevision === 'number' ? parsed.pendingRevision : 0,
          lastAlignedAt,
        };
      } catch {
        return null;
      }
    },
    async write({ accountKey }, state) {
      if (!storage) return;
      try {
        storage.setItem(storageKey(accountKey), JSON.stringify(state));
      } catch {
        // Storage is best-effort: a failed write only means an extra sync later.
      }
    },
  };
}

/** Convert a `data:image/png;base64,...` URL into a Blob for the avatar store. */
export function dataUrlToPngBlob(dataUrl: string): Blob | null {
  const comma = dataUrl.indexOf(',');
  if (comma < 0 || !dataUrl.slice(0, comma).startsWith('data:image/png')) return null;
  try {
    const binary = atob(dataUrl.slice(comma + 1));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return new Blob([bytes], { type: 'image/png' });
  } catch {
    return null;
  }
}

/**
 * One shared `online` listener instead of one per mounted avatar surface.
 * Handlers are idempotent (they re-check pending state before pushing).
 */
const retryHandlers = new Set<() => void>();
let onlineBound = false;

export function registerCloudAvatarRetry(handler: () => void): () => void {
  retryHandlers.add(handler);
  if (!onlineBound && typeof window !== 'undefined') {
    window.addEventListener('online', () => {
      for (const retry of retryHandlers) retry();
    });
    onlineBound = true;
  }
  return () => {
    retryHandlers.delete(handler);
  };
}
