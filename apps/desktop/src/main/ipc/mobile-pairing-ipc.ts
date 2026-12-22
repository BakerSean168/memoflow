import { ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import {
  MobilePairingChannels,
  MobilePairingCreateInviteRequestSchema,
  MobilePairingProfileRequestSchema,
  MobilePairingRevokeGrantRequestSchema,
  MobilePairingSetRemoteAccessRequestSchema,
} from '@memoflow/desktop-contracts';
import { fail, ok, ResultErrorException } from '@memoflow/transport-contracts/result';
import type { DesktopProfileRuntimeManager } from '../profile/desktop-profile-runtime-manager';

type MobilePairingProfiles = Pick<
  DesktopProfileRuntimeManager,
  | 'getActiveProfileId'
  | 'getProfileGeneration'
  | 'getMobilePairingStatus'
  | 'setMobilePairingRemoteAccess'
  | 'createMobilePairingInvite'
  | 'listMobilePairingGrants'
  | 'revokeMobilePairingGrant'
  | 'revokeAllMobilePairingGrants'
>;

function failure(error: unknown) {
  if (error instanceof ResultErrorException) {
    return fail({ code: error.code, message: error.message });
  }
  return fail({ code: 'MOBILE_PAIRING_FAILED', message: '远程配对操作失败' });
}

/**
 * Mobile pairing control IPC (#1690 B2-a1). Only the main window's main frame
 * for the current active unlocked Profile can call these channels. The
 * one-time pairing credential is returned only in the CREATE_INVITE response:
 * it is never broadcast, persisted or logged.
 */
export function registerMobilePairingIpc(
  profiles: MobilePairingProfiles,
  mainWindow: () => BrowserWindow | null,
): void {
  const requireSender = (event: IpcMainInvokeEvent) => {
    const owner = mainWindow();
    const frame = event.senderFrame;
    if (
      !owner ||
      owner.isDestroyed() ||
      mainWindow() !== owner ||
      event.sender !== owner.webContents ||
      !frame ||
      frame !== owner.webContents.mainFrame
    ) {
      return null;
    }
    return owner;
  };

  const requireProfile = (
    owner: BrowserWindow,
    profileId: string,
  ): { generation: number } | null => {
    if (mainWindow() !== owner || owner.isDestroyed()) return null;
    if (profiles.getActiveProfileId() !== profileId) return null;
    return { generation: profiles.getProfileGeneration() };
  };

  const denied = () => fail({ code: 'PROFILE_UNAVAILABLE', message: '当前账户不可用' });

  const broadcastChanged = (owner: BrowserWindow, profileId: string, generation: number): void => {
    if (mainWindow() !== owner || owner.isDestroyed()) return;
    if (profiles.getActiveProfileId() !== profileId) return;
    if (profiles.getProfileGeneration() !== generation) return;
    try {
      const status = profiles.getMobilePairingStatus(profileId, generation);
      owner.webContents.send(MobilePairingChannels.CHANGED, status);
    } catch {
      // A Profile that locked or switched while notifying needs no follow-up.
    }
  };

  ipcMain.handle(MobilePairingChannels.GET_STATUS, async (event, raw: unknown) => {
    const owner = requireSender(event);
    if (!owner) return denied();
    const parsed = MobilePairingProfileRequestSchema.safeParse(raw);
    if (!parsed.success) return fail({ code: 'INVALID_REQUEST', message: '无效的配对请求' });
    const state = requireProfile(owner, parsed.data.profileId);
    if (!state) return denied();
    try {
      return ok(profiles.getMobilePairingStatus(parsed.data.profileId, state.generation));
    } catch (error) {
      return failure(error);
    }
  });

  ipcMain.handle(MobilePairingChannels.SET_REMOTE_ACCESS, async (event, raw: unknown) => {
    const owner = requireSender(event);
    if (!owner) return denied();
    const parsed = MobilePairingSetRemoteAccessRequestSchema.safeParse(raw);
    if (!parsed.success) return fail({ code: 'INVALID_REQUEST', message: '无效的配对请求' });
    const state = requireProfile(owner, parsed.data.profileId);
    if (!state) return denied();
    try {
      const status = await profiles.setMobilePairingRemoteAccess(
        parsed.data.profileId,
        state.generation,
        parsed.data.enabled,
      );
      if (
        mainWindow() !== owner ||
        owner.isDestroyed() ||
        profiles.getActiveProfileId() !== parsed.data.profileId ||
        profiles.getProfileGeneration() !== state.generation
      ) {
        return denied();
      }
      broadcastChanged(owner, parsed.data.profileId, state.generation);
      return ok(status);
    } catch (error) {
      return failure(error);
    }
  });

  ipcMain.handle(MobilePairingChannels.CREATE_INVITE, async (event, raw: unknown) => {
    const owner = requireSender(event);
    if (!owner) return denied();
    const parsed = MobilePairingCreateInviteRequestSchema.safeParse(raw);
    if (!parsed.success) return fail({ code: 'INVALID_REQUEST', message: '无效的配对请求' });
    const state = requireProfile(owner, parsed.data.profileId);
    if (!state) return denied();
    try {
      const invite = await profiles.createMobilePairingInvite(
        parsed.data.profileId,
        state.generation,
        parsed.data.label ? { label: parsed.data.label } : {},
      );
      if (
        mainWindow() !== owner ||
        owner.isDestroyed() ||
        profiles.getActiveProfileId() !== parsed.data.profileId ||
        profiles.getProfileGeneration() !== state.generation
      ) {
        return denied();
      }
      broadcastChanged(owner, parsed.data.profileId, state.generation);
      return ok(invite);
    } catch (error) {
      return failure(error);
    }
  });

  ipcMain.handle(MobilePairingChannels.LIST_GRANTS, async (event, raw: unknown) => {
    const owner = requireSender(event);
    if (!owner) return denied();
    const parsed = MobilePairingProfileRequestSchema.safeParse(raw);
    if (!parsed.success) return fail({ code: 'INVALID_REQUEST', message: '无效的配对请求' });
    const state = requireProfile(owner, parsed.data.profileId);
    if (!state) return denied();
    try {
      return ok(await profiles.listMobilePairingGrants(parsed.data.profileId, state.generation));
    } catch (error) {
      return failure(error);
    }
  });

  ipcMain.handle(MobilePairingChannels.REVOKE_GRANT, async (event, raw: unknown) => {
    const owner = requireSender(event);
    if (!owner) return denied();
    const parsed = MobilePairingRevokeGrantRequestSchema.safeParse(raw);
    if (!parsed.success) return fail({ code: 'INVALID_REQUEST', message: '无效的配对请求' });
    const state = requireProfile(owner, parsed.data.profileId);
    if (!state) return denied();
    try {
      const revoked = await profiles.revokeMobilePairingGrant(
        parsed.data.profileId,
        state.generation,
        parsed.data.grantId,
      );
      if (
        mainWindow() !== owner ||
        owner.isDestroyed() ||
        profiles.getActiveProfileId() !== parsed.data.profileId ||
        profiles.getProfileGeneration() !== state.generation
      ) {
        return denied();
      }
      broadcastChanged(owner, parsed.data.profileId, state.generation);
      return ok({ revoked });
    } catch (error) {
      return failure(error);
    }
  });

  ipcMain.handle(MobilePairingChannels.REVOKE_ALL, async (event, raw: unknown) => {
    const owner = requireSender(event);
    if (!owner) return denied();
    const parsed = MobilePairingProfileRequestSchema.safeParse(raw);
    if (!parsed.success) return fail({ code: 'INVALID_REQUEST', message: '无效的配对请求' });
    const state = requireProfile(owner, parsed.data.profileId);
    if (!state) return denied();
    try {
      const result = await profiles.revokeAllMobilePairingGrants(
        parsed.data.profileId,
        state.generation,
      );
      if (
        mainWindow() !== owner ||
        owner.isDestroyed() ||
        profiles.getActiveProfileId() !== parsed.data.profileId ||
        profiles.getProfileGeneration() !== state.generation
      ) {
        return denied();
      }
      broadcastChanged(owner, parsed.data.profileId, state.generation);
      return ok(result);
    } catch (error) {
      return failure(error);
    }
  });
}
