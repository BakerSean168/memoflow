import { ipcMain } from 'electron';
import { CloudAvatarScopeSchema, type CloudAvatarScope } from '@memoflow/account-contracts';
import { ok, fail } from '@memoflow/transport-contracts/result';
import { createLogger } from '@memoflow/utils/logger';
import {
  ProfileAvatarChannels,
  ProfileAvatarCloudSyncStateSchema,
  SaveProfileAvatarRequestSchema,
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
 * data directory. The renderer supplies an expected id, never a path. A stale
 * request must not silently retarget a newly active Profile.
 *
 * Issue #1368 finding 06: the cloud delivery state is stored in the same
 * Profile database so the offline-change guard can count an unsynced avatar
 * after a restart or while the Profile is closed.
 */
export function registerProfileAvatarIpc(runtime: DesktopProfileRuntimeManager): void {
  const store = new ProfileAvatarStore(runtime.getSharedResolver());

  const matches = (scope: CloudAvatarScope) =>
    scope.profileId !== null &&
    scope.profileId === runtime.getActiveProfileId() &&
    scope.accountKey === runtime.getActiveProfileDescriptorSync()?.cloudBinding?.cloudAccountId;
  const changed = () => fail({ code: 'CONFLICT', message: '连接已切换' });
  const saveStateSchema = CloudAvatarScopeSchema.extend({
    state: ProfileAvatarCloudSyncStateSchema,
  });

  ipcMain.handle(ProfileAvatarChannels.LOAD, async (_event, expectedId: unknown) => {
    const profileId = runtime.getActiveProfileId();
    if (!profileId || profileId !== expectedId) return changed();
    return ok(await store.read(profileId));
  });

  ipcMain.handle(ProfileAvatarChannels.SAVE, async (_event, input: unknown) => {
    const profileId = runtime.getActiveProfileId();
    if (!profileId) return fail({ code: 'NO_ACTIVE_PROFILE', message: '请先打开一个连接' });
    const parsed = SaveProfileAvatarRequestSchema.safeParse(input);
    if (!parsed.success) return fail({ code: 'VALIDATION_ERROR', message: '头像参数无效' });
    if (profileId !== parsed.data.profileId) return changed();
    try {
      return ok(await store.write(profileId, parsed.data.dataUrl));
    } catch (error) {
      logger.warn('Could not save Profile avatar', { profileId, error });
      return fail({
        code: 'AVATAR_SAVE_FAILED',
        message: error instanceof Error ? error.message : '头像保存失败',
      });
    }
  });

  ipcMain.handle(ProfileAvatarChannels.CLOUD_SYNC_STATE_LOAD, async (_event, input: unknown) => {
    const parsed = CloudAvatarScopeSchema.safeParse(input);
    if (!parsed.success || !matches(parsed.data)) return changed();
    const db = getPowerSyncDatabase();
    if (!db) return changed();
    try {
      return ok(await readProfileAvatarSyncState(db, parsed.data.accountKey));
    } catch (error: unknown) {
      logger.warn('Could not read avatar cloud sync state', {
        errorType: error instanceof Error ? error.name : typeof error,
      });
      return fail({ code: 'AVATAR_SYNC_STATE_LOAD_FAILED', message: '头像同步状态读取失败' });
    }
  });

  ipcMain.handle(ProfileAvatarChannels.CLOUD_SYNC_STATE_SAVE, async (_event, input: unknown) => {
    const parsed = saveStateSchema.safeParse(input);
    if (!parsed.success) {
      return fail({ code: 'VALIDATION_ERROR', message: '头像同步状态无效' });
    }
    const db = getPowerSyncDatabase();
    if (!db) return fail({ code: 'NO_ACTIVE_PROFILE', message: '请先打开一个连接' });
    if (!matches(parsed.data)) return changed();
    try {
      const { accountKey, state } = parsed.data;
      await writeProfileAvatarSyncState(db, accountKey, state);
      return ok(state);
    } catch (error: unknown) {
      logger.warn('Could not persist avatar cloud sync state', {
        errorType: error instanceof Error ? error.name : typeof error,
      });
      return fail({ code: 'AVATAR_SYNC_STATE_SAVE_FAILED', message: '头像同步状态保存失败' });
    }
  });
}
