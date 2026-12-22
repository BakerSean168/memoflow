import { EventEmitter } from 'node:events';
import { ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MobilePairingChannels } from '@memoflow/desktop-contracts';
import { ResultErrorException } from '@memoflow/transport-contracts/result';
import { registerMobilePairingIpc } from './mobile-pairing-ipc';

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() } }));

type Handler = (event: IpcMainInvokeEvent, input?: unknown) => Promise<unknown>;

function createFixture() {
  const mainFrame = {};
  const sender = Object.assign(new EventEmitter(), {
    mainFrame,
    send: vi.fn(),
  });
  const owner = Object.assign(new EventEmitter(), {
    webContents: sender,
    isDestroyed: () => false,
  });
  const profiles = {
    getActiveProfileId: vi.fn(() => 'profile-a'),
    getProfileGeneration: vi.fn(() => 3),
    getMobilePairingStatus: vi.fn(() => ({
      profileId: 'profile-a',
      remoteAccessEnabled: true,
      lanBaseUrls: ['http://192.168.1.20:4001'],
    })),
    setMobilePairingRemoteAccess: vi.fn(
      async (_profileId: string, _gen: number, enabled: boolean) => ({
        profileId: 'profile-a',
        remoteAccessEnabled: enabled,
        lanBaseUrls: enabled ? ['http://192.168.1.20:4001'] : [],
      }),
    ),
    createMobilePairingInvite: vi.fn(async () => ({
      code: 'MFPAIR1:code',
      qrUri: 'memoflow://pair?code=MFPAIR1%3Acode',
      baseUrl: 'http://192.168.1.20:4001',
      expiresAt: '2099-01-01T00:00:00.000Z',
    })),
    listMobilePairingGrants: vi.fn(async () => []),
    revokeMobilePairingGrant: vi.fn(async () => true),
    revokeAllMobilePairingGrants: vi.fn(async () => ({ revoked: 1, failed: 0 })),
  };
  const handlers = new Map<string, Handler>();
  vi.mocked(ipcMain.handle).mockImplementation((channel, handler) => {
    handlers.set(channel, handler as Handler);
  });
  registerMobilePairingIpc(profiles as never, () => owner as unknown as BrowserWindow);
  const invoke = (
    channel: string,
    input: unknown,
    event: { sender?: unknown; senderFrame?: unknown } = {},
  ) =>
    handlers.get(channel)!(
      {
        sender: event.sender ?? sender,
        senderFrame: event.senderFrame === undefined ? mainFrame : event.senderFrame,
      } as unknown as IpcMainInvokeEvent,
      input,
    );
  return { owner, sender, mainFrame, profiles, invoke };
}

describe('registerMobilePairingIpc', () => {
  beforeEach(() => {
    vi.mocked(ipcMain.handle).mockClear();
  });

  it('registers every pairing channel', () => {
    createFixture();
    expect([...vi.mocked(ipcMain.handle).mock.calls.map(([channel]) => channel)]).toEqual([
      MobilePairingChannels.GET_STATUS,
      MobilePairingChannels.SET_REMOTE_ACCESS,
      MobilePairingChannels.CREATE_INVITE,
      MobilePairingChannels.LIST_GRANTS,
      MobilePairingChannels.REVOKE_GRANT,
      MobilePairingChannels.REVOKE_ALL,
    ]);
  });

  it('accepts only the main window main frame for the active unlocked Profile', async () => {
    const { invoke, profiles, sender } = createFixture();
    expect(
      await invoke(MobilePairingChannels.GET_STATUS, { profileId: 'profile-a' }, { sender: {} }),
    ).toMatchObject({ ok: false, error: { code: 'PROFILE_UNAVAILABLE' } });
    expect(
      await invoke(
        MobilePairingChannels.GET_STATUS,
        { profileId: 'profile-a' },
        { senderFrame: {} },
      ),
    ).toMatchObject({ ok: false, error: { code: 'PROFILE_UNAVAILABLE' } });
    profiles.getActiveProfileId.mockReturnValue('profile-b');
    expect(
      await invoke(MobilePairingChannels.SET_REMOTE_ACCESS, {
        profileId: 'profile-a',
        enabled: true,
      }),
    ).toMatchObject({ ok: false, error: { code: 'PROFILE_UNAVAILABLE' } });
    expect(profiles.setMobilePairingRemoteAccess).not.toHaveBeenCalled();
    expect(sender.send).not.toHaveBeenCalled();
  });

  it('validates requests and returns status for the active Profile', async () => {
    const { invoke, profiles } = createFixture();
    expect(
      await invoke(MobilePairingChannels.GET_STATUS, { profileId: 'profile-a' }),
    ).toMatchObject({
      ok: true,
      data: { profileId: 'profile-a', remoteAccessEnabled: true },
    });
    expect(
      await invoke(MobilePairingChannels.SET_REMOTE_ACCESS, { profileId: 'profile-a' }),
    ).toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } });
    expect(profiles.setMobilePairingRemoteAccess).not.toHaveBeenCalled();
  });

  it('sets remote access for the captured generation and broadcasts sanitized status', async () => {
    const { invoke, profiles, sender } = createFixture();
    const result = await invoke(MobilePairingChannels.SET_REMOTE_ACCESS, {
      profileId: 'profile-a',
      enabled: true,
    });
    expect(profiles.setMobilePairingRemoteAccess).toHaveBeenCalledWith('profile-a', 3, true);
    expect(result).toMatchObject({ ok: true, data: { remoteAccessEnabled: true } });
    expect(sender.send).toHaveBeenCalledWith(MobilePairingChannels.CHANGED, {
      profileId: 'profile-a',
      remoteAccessEnabled: true,
      lanBaseUrls: ['http://192.168.1.20:4001'],
    });
  });

  it('returns the one-time invite only in the request response, never in broadcasts', async () => {
    const { invoke, sender } = createFixture();
    const result = await invoke(MobilePairingChannels.CREATE_INVITE, {
      profileId: 'profile-a',
      label: 'Phone',
    });
    expect(result).toMatchObject({
      ok: true,
      data: { code: 'MFPAIR1:code', baseUrl: 'http://192.168.1.20:4001' },
    });
    expect(sender.send).toHaveBeenCalledWith(MobilePairingChannels.CHANGED, {
      profileId: 'profile-a',
      remoteAccessEnabled: true,
      lanBaseUrls: ['http://192.168.1.20:4001'],
    });
    expect(JSON.stringify(sender.send.mock.calls)).not.toContain('MFPAIR1:code');
  });

  it('maps manager failures to stable result errors and revokes grants after validation', async () => {
    const { invoke, profiles, sender } = createFixture();
    profiles.createMobilePairingInvite.mockRejectedValueOnce(
      new ResultErrorException('disabled', 'REMOTE_ACCESS_DISABLED'),
    );
    expect(
      await invoke(MobilePairingChannels.CREATE_INVITE, { profileId: 'profile-a' }),
    ).toMatchObject({ ok: false, error: { code: 'REMOTE_ACCESS_DISABLED' } });
    expect(
      await invoke(MobilePairingChannels.REVOKE_GRANT, {
        profileId: 'profile-a',
        grantId: 'grant-1',
      }),
    ).toMatchObject({ ok: true, data: { revoked: true } });
    expect(profiles.revokeMobilePairingGrant).toHaveBeenCalledWith('profile-a', 3, 'grant-1');
    expect(
      await invoke(MobilePairingChannels.REVOKE_ALL, { profileId: 'profile-a' }),
    ).toMatchObject({ ok: true, data: { revoked: 1, failed: 0 } });
    expect(sender.send).toHaveBeenLastCalledWith(
      MobilePairingChannels.CHANGED,
      expect.objectContaining({ profileId: 'profile-a' }),
    );
  });
});
