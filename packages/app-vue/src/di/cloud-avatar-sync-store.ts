import type { IResultIpcClient } from '@memoflow/ipc-client';
import {
  ProfileAvatarChannels,
  type ProfileAvatarCloudSyncState,
} from '@memoflow/desktop-contracts';
import {
  createBrowserCloudAvatarSyncStore,
  type CloudAvatarSyncState,
  type CloudAvatarSyncStateStore,
} from '@memoflow/account-ui';

/**
 * Desktop cloud-avatar delivery state (Issue #1368 finding 06). The active
 * Profile database is the authority: the same row that the renderer reads also
 * lets the offline-change guard count an unsynced avatar after a restart or
 * while the Profile is closed.
 */
export function createDesktopCloudAvatarSyncStore(
  ipc: IResultIpcClient,
): CloudAvatarSyncStateStore {
  return {
    async read(scope) {
      const result = await ipc.invoke<ProfileAvatarCloudSyncState | null>(
        ProfileAvatarChannels.CLOUD_SYNC_STATE_LOAD,
        scope,
      );
      if (!result.ok) throw new Error('AVATAR_SYNC_STATE_LOAD_FAILED');
      return result.data;
    },
    async write(scope, state) {
      const result = await ipc.invoke<ProfileAvatarCloudSyncState>(
        ProfileAvatarChannels.CLOUD_SYNC_STATE_SAVE,
        { ...scope, state },
      );
      if (!result.ok) throw new Error('AVATAR_SYNC_STATE_SAVE_FAILED');
    },
  };
}

/** Web shell: account-scoped browser storage is the platform persistence. */
export function createWebCloudAvatarSyncStore(
  storage: Pick<Storage, 'getItem' | 'setItem'> | undefined = typeof localStorage === 'undefined'
    ? undefined
    : localStorage,
): CloudAvatarSyncStateStore {
  return createBrowserCloudAvatarSyncStore(storage ?? null);
}

export type { CloudAvatarSyncState, CloudAvatarSyncStateStore };
