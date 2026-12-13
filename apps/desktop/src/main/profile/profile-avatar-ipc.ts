import { ipcMain } from 'electron';
import { ok, fail } from '@memoflow/transport-contracts/result';
import { createLogger } from '@memoflow/utils/logger';
import {
  ProfileAvatarChannels,
  ProfileAvatarCloudSyncStateSchema,
  type ProfileAvatarCloudSyncState,
} from '@memoflow/desktop-contracts';
import type { DesktopProfileRuntimeManager } from './desktop-profile-runtime-manager';
import { ProfileAvatarStore } from './profile-avatar-store';
import {
  readProfileAvatarSyncState,
  writeProfileAvatarSyncState,
} from './profile-avatar-sync-state';
import { getPowerSyncDatabase } from '../database/powersync';

const logger = createLogger('ProfileAvatarIpc');

/**
 * Avatar IPC is scoped to the active Profile: the file lives in that Profile's
 * data directory and switching Profiles changes the target without a renderer
 * supplied id. Issue #858.
 *
 * Issue #1368 finding 06: the cloud delivery state is stored in the same
 * Profile database so the offline-change guard can count an unsynced avatar
 * after a restart or while the Profile is closed.
 */
export function registerProfileAvatarIpc(runtime: DesktopProfileRuntimeManager): void {
  const store = new ProfileAvatarStore(runtime.getSharedResolver());

  ipcMain.handle(ProfileAvatarChannels.LOAD, async () => {
    const profileId = runtime.getActiveProfileId();
    if (!profileId) return ok(null);
    return ok(await store.read(profileId));
  });

  ipcMain.handle(ProfileAvatarChannels.SAVE, async (_event, input: unknown) => {
    const profileId = runtime.getActiveProfileId();
    if (!profileId) return fail({ code: 'NO_ACTIVE_PROFILE', message: '请先打开一个连接' });
    try {
      return ok(await store.write(profileId, input as string));
    } catch (error) {
      logger.warn('Could not save Profile avatar', { profileId, error });
      return fail({
        code: 'AVATAR_SAVE_FAILED',
        message: error instanceof Error ? error.message : '头像保存失败',
      });
    }
  });

  ipcMain.handle(ProfileAvatarChannels.CLOUD_SYNC_STATE_LOAD, async () => {
    const db = getPowerSyncDatabase();
    if (!db) return ok(null);
    try {
      return ok(await readProfileAvatarSyncState(db));
    } catch (error: unknown) {
      logger.warn('Could not read avatar cloud sync state', {
        errorType: error instanceof Error ? error.name : typeof error,
      });
      return ok(null);
    }
  });

  ipcMain.handle(ProfileAvatarChannels.CLOUD_SYNC_STATE_SAVE, async (_event, input: unknown) => {
    const parsed = ProfileAvatarCloudSyncStateSchema.safeParse(input);
    if (!parsed.success) {
      return fail({ code: 'VALIDATION_ERROR', message: '头像同步状态无效' });
    }
    const db = getPowerSyncDatabase();
    if (!db) return fail({ code: 'NO_ACTIVE_PROFILE', message: '请先打开一个连接' });
    const ownerId = runtime.getActiveProfileDescriptorSync()?.cloudBinding?.cloudAccountId ?? '';
    try {
      const state: ProfileAvatarCloudSyncState = parsed.data;
      await writeProfileAvatarSyncState(db, ownerId, state);
      return ok(state);
    } catch (error: unknown) {
      logger.warn('Could not persist avatar cloud sync state', {
        errorType: error instanceof Error ? error.name : typeof error,
      });
      return fail({ code: 'AVATAR_SYNC_STATE_SAVE_FAILED', message: '头像同步状态保存失败' });
    }
  });
}
