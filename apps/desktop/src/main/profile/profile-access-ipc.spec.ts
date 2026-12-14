import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { ipcMain } from 'electron';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ProfileAccessChannels } from '@memoflow/desktop-contracts';
import { ResultErrorException } from '@memoflow/transport-contracts/result';
import { resolveDesktopStorageRoots } from '../paths/desktop-storage-roots';
import { createSharedPathResolver } from '../paths/shared-path-resolver';
import { registerProfileAccessIpc } from './profile-access-ipc';
import { ProfileAutoEnterPreference } from './profile-auto-enter-preference';
import { ProfileCleanupError } from './profile-cleanup';
import { suppressProfileAutoEnterForLaunch } from './profile-auto-enter-suppression';

const accessLogs = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock('@memoflow/utils/logger', () => ({ createLogger: () => accessLogs }));

function createWindowManager() {
  return {
    isProfileAccessWindow: vi.fn(() => true),
    isActiveProfileWindow: vi.fn(() => true),
    isMainWindowForProfile: vi.fn(() => false),
    transitionToMainWindow: vi.fn(async () => true),
  };
}

/** An identity-window sender whose lifetime the main process can observe. */
function liveSender() {
  let destroyed = false;
  const sender = new EventEmitter() as EventEmitter & {
    isDestroyed: () => boolean;
    destroy: () => void;
  };
  sender.isDestroyed = () => destroyed;
  sender.destroy = () => {
    destroyed = true;
    sender.emit('destroyed');
  };
  return sender;
}

// The runtime memoizes one shared resolver and the summary projection reads
// avatars through it, so the double returns a real resolver whose test root
// holds no avatar files.
const platform =
  process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux';
const sharedResolver = createSharedPathResolver(
  resolveDesktopStorageRoots({
    platform,
    channel: 'test',
    home: os.tmpdir(),
    env: { MEMOFLOW_DESKTOP_STORAGE_TEST_ROOT: path.join(os.tmpdir(), 'memoflow-access-ipc') },
  }),
);

type Handler = (_event: unknown, input?: unknown) => Promise<unknown>;

describe('registerProfileAccessIpc', () => {
  let windowManager: ReturnType<typeof createWindowManager>;

  beforeEach(() => {
    vi.clearAllMocks();
    windowManager = createWindowManager();
  });

  it('returns local capabilities while cloud validation is still pending', async () => {
    const handlers = new Map<string, Handler>();
    vi.mocked(ipcMain.handle).mockImplementation((channel, handler) => {
      handlers.set(channel, handler as Handler);
    });
    const profile = {
      profileId: 'local-1',
      profileKind: 'registered',
      cloudBinding: { cloudAccountId: 'cloud-1' },
    };
    const runtime = {
      getActiveProfileDescriptorSync: vi.fn(() => profile),
      getSharedResolver: () => sharedResolver,
      hasCredential: vi.fn(async () => false),
      hasRememberedKey: vi.fn(async () => false),
    };
    const cloud = {
      getState: vi.fn(async () => 'CHECKING'),
      restore: vi.fn(() => new Promise(() => undefined)),
    };
    registerProfileAccessIpc({} as never, runtime as never, cloud as never, windowManager as never);
    await expect(handlers.get(ProfileAccessChannels.GET_SNAPSHOT)?.({})).resolves.toMatchObject({
      ok: true,
      data: {
        unlockState: 'UNLOCKED',
        cloudState: 'CHECKING',
        capabilities: { local: true, sync: false, cloudAi: false, repositoryConnection: false },
      },
    });
    expect(cloud.restore).not.toHaveBeenCalled();
  });

  it('does not publish an unlocked snapshot after the profile changes during its local reads', async () => {
    const handlers = new Map<string, Handler>();
    vi.mocked(ipcMain.handle).mockImplementation((channel, handler) => {
      handlers.set(channel, handler as Handler);
    });
    const runtime = {
      getActiveProfileDescriptorSync: vi.fn().mockReturnValue({ profileId: 'old-profile' }),
      getSharedResolver: () => sharedResolver,
      hasCredential: vi.fn(async () => false),
      hasRememberedKey: vi.fn(async () => false),
    };
    const cloud = {
      getState: vi.fn(async () => {
        runtime.getActiveProfileDescriptorSync.mockReturnValue(null);
        return 'ONLINE';
      }),
    };
    registerProfileAccessIpc({} as never, runtime as never, cloud as never, windowManager as never);
    await expect(handlers.get(ProfileAccessChannels.GET_SNAPSHOT)?.({})).resolves.toMatchObject({
      ok: true,
      data: {
        profile: null,
        unlockState: 'LOCKED',
        capabilities: { local: false, sync: false, cloudAi: false },
      },
    });
  });

  it.each([null, '../outside', { profileId: '../outside' }, { profileId: 'valid', password: 'x' }])(
    'rejects malformed selection %j before lifecycle access',
    async (input) => {
      const handlers = new Map<string, Handler>();
      vi.mocked(ipcMain.handle).mockImplementation((channel, handler) => {
        handlers.set(channel, handler as Handler);
      });
      const runtime = { openProfile: vi.fn() };
      registerProfileAccessIpc({} as never, runtime as never, {} as never, windowManager as never);
      expect(await handlers.get(ProfileAccessChannels.SELECT)?.({}, input)).toMatchObject({
        ok: false,
        error: { code: 'INVALID_REQUEST' },
      });
      expect(runtime.openProfile).not.toHaveBeenCalled();
    },
  );

  it('opens the exact selected local account and commits the main window in the same step', async () => {
    const handlers = new Map<string, Handler>();
    vi.mocked(ipcMain.handle).mockImplementation((channel, handler) => {
      handlers.set(channel, handler as Handler);
    });
    const sender = liveSender();
    let activeProfileId: string | null = null;
    const runtime = {
      getActiveProfileId: () => activeProfileId,
      getProfileGeneration: () => 7,
      getActiveProfileResolver: () => ({ mainWindowStatePath: '/main-window.json' }),
      openProfile: vi.fn(async () => {
        activeProfileId = 'second-local';
      }),
      deactivateProfile: vi.fn(async () => {
        activeProfileId = null;
      }),
    };
    registerProfileAccessIpc({} as never, runtime as never, {} as never, windowManager as never);
    expect(
      await handlers.get(ProfileAccessChannels.SELECT)?.(
        { sender },
        { profileId: 'second-local', password: 'account-password', remember: true },
      ),
    ).toMatchObject({ ok: true });
    expect(runtime.openProfile).toHaveBeenCalledWith('second-local', 'account-password', {
      remember: true,
      signal: expect.any(AbortSignal),
      expectedProfileGeneration: 7,
    });
    // The activated Profile reaches its main window through the same
    // main-process step; the renderer never asks for a second transition.
    expect(windowManager.transitionToMainWindow).toHaveBeenCalledWith(
      'second-local',
      '/main-window.json',
    );
    expect(runtime.deactivateProfile).not.toHaveBeenCalled();
    expect(accessLogs.warn).not.toHaveBeenCalled();
  });

  it('refuses selection from a renderer that is not the live identity window', async () => {
    const handlers = new Map<string, Handler>();
    vi.mocked(ipcMain.handle).mockImplementation((channel, handler) => {
      handlers.set(channel, handler as Handler);
    });
    windowManager.isProfileAccessWindow.mockReturnValue(false);
    const runtime = {
      getActiveProfileId: () => null,
      getProfileGeneration: () => 1,
      openProfile: vi.fn(),
      deactivateProfile: vi.fn(),
    };
    registerProfileAccessIpc({} as never, runtime as never, {} as never, windowManager as never);

    expect(
      await handlers.get(ProfileAccessChannels.SELECT)?.(
        { sender: liveSender() },
        { profileId: 'second-local' },
      ),
    ).toMatchObject({ ok: false, error: { code: 'UNAVAILABLE' } });
    expect(runtime.openProfile).not.toHaveBeenCalled();
    expect(windowManager.transitionToMainWindow).not.toHaveBeenCalled();
  });

  it('aborts activation as soon as its identity window closes', async () => {
    const handlers = new Map<string, Handler>();
    vi.mocked(ipcMain.handle).mockImplementation((channel, handler) => {
      handlers.set(channel, handler as Handler);
    });
    const sender = liveSender();
    const runtime = {
      getActiveProfileId: () => null,
      getProfileGeneration: () => 3,
      openProfile: vi.fn(
        async (_profileId: string, _password: string, options: { signal?: AbortSignal }) => {
          sender.destroy();
          expect(options.signal?.aborted).toBe(true);
          throw new DOMException('aborted', 'AbortError');
        },
      ),
      deactivateProfile: vi.fn(),
    };
    registerProfileAccessIpc({} as never, runtime as never, {} as never, windowManager as never);

    expect(
      await handlers.get(ProfileAccessChannels.SELECT)?.({ sender }, { profileId: 'second-local' }),
    ).toMatchObject({ ok: false, error: { code: 'PROFILE_OPEN_CANCELLED' } });
    expect(windowManager.transitionToMainWindow).not.toHaveBeenCalled();
    expect(accessLogs.warn).not.toHaveBeenCalled();
  });

  it('rolls back an activation whose identity window closed before the commit', async () => {
    const handlers = new Map<string, Handler>();
    vi.mocked(ipcMain.handle).mockImplementation((channel, handler) => {
      handlers.set(channel, handler as Handler);
    });
    const sender = liveSender();
    let activeProfileId: string | null = null;
    const runtime = {
      getActiveProfileId: () => activeProfileId,
      getProfileGeneration: () => 4,
      getActiveProfileResolver: () => ({ mainWindowStatePath: '/main-window.json' }),
      openProfile: vi.fn(async () => {
        activeProfileId = 'second-local';
        sender.destroy();
      }),
      deactivateProfile: vi.fn(async () => {
        activeProfileId = null;
      }),
    };
    registerProfileAccessIpc({} as never, runtime as never, {} as never, windowManager as never);

    expect(
      await handlers.get(ProfileAccessChannels.SELECT)?.({ sender }, { profileId: 'second-local' }),
    ).toMatchObject({ ok: false, error: { code: 'PROFILE_OPEN_CANCELLED' } });
    // A late activation is never left running without its window.
    expect(runtime.deactivateProfile).toHaveBeenCalledOnce();
    expect(windowManager.transitionToMainWindow).not.toHaveBeenCalled();
  });

  it('rolls back an activation whose main-window commit is refused', async () => {
    const handlers = new Map<string, Handler>();
    vi.mocked(ipcMain.handle).mockImplementation((channel, handler) => {
      handlers.set(channel, handler as Handler);
    });
    const sender = liveSender();
    let activeProfileId: string | null = null;
    const runtime = {
      getActiveProfileId: () => activeProfileId,
      getProfileGeneration: () => 5,
      getActiveProfileResolver: () => ({ mainWindowStatePath: '/main-window.json' }),
      openProfile: vi.fn(async () => {
        activeProfileId = 'second-local';
      }),
      deactivateProfile: vi.fn(async () => {
        activeProfileId = null;
      }),
    };
    windowManager.transitionToMainWindow.mockResolvedValue(false);
    registerProfileAccessIpc({} as never, runtime as never, {} as never, windowManager as never);

    expect(
      await handlers.get(ProfileAccessChannels.SELECT)?.({ sender }, { profileId: 'second-local' }),
    ).toMatchObject({ ok: false, error: { code: 'PROFILE_OPEN_FAILED' } });
    expect(runtime.deactivateProfile).toHaveBeenCalledOnce();
    expect(activeProfileId).toBeNull();
  });

  it('reports the password-required routing result without logging it as a defect', async () => {
    const handlers = new Map<string, Handler>();
    vi.mocked(ipcMain.handle).mockImplementation((channel, handler) => {
      handlers.set(channel, handler as Handler);
    });
    const runtime = {
      getActiveProfileId: () => null,
      getProfileGeneration: () => 1,
      openProfile: vi
        .fn()
        .mockRejectedValue(
          new ResultErrorException('此本地账户需要密码解锁', 'PROFILE_PASSWORD_REQUIRED'),
        ),
    };
    registerProfileAccessIpc({} as never, runtime as never, {} as never, windowManager as never);

    expect(
      await handlers.get(ProfileAccessChannels.SELECT)?.(
        { sender: liveSender() },
        { profileId: 'local-2' },
      ),
    ).toMatchObject({ ok: false, error: { code: 'PROFILE_PASSWORD_REQUIRED' } });
    expect(accessLogs.warn).not.toHaveBeenCalled();
  });

  it('logs the target Profile and the error when a direct selection fails', async () => {
    const handlers = new Map<string, Handler>();
    vi.mocked(ipcMain.handle).mockImplementation((channel, handler) => {
      handlers.set(channel, handler as Handler);
    });
    const failure = new Error('Object has been destroyed');
    const registry = {
      list: vi.fn(async () => [{ profileId: 'local-2', displayName: 'Local Two' }]),
    };
    const runtime = {
      getActiveProfileId: () => null,
      getProfileGeneration: () => 1,
      openProfile: vi.fn().mockRejectedValue(failure),
    };
    registerProfileAccessIpc(
      registry as never,
      runtime as never,
      {} as never,
      windowManager as never,
    );

    expect(
      await handlers.get(ProfileAccessChannels.SELECT)?.(
        { sender: liveSender() },
        { profileId: 'local-2' },
      ),
    ).toMatchObject({ ok: false, error: { code: 'PROFILE_OPEN_FAILED' } });
    expect(accessLogs.warn).toHaveBeenCalledTimes(1);
    expect(accessLogs.warn).toHaveBeenCalledWith('Selected Profile could not be opened', {
      profileId: 'local-2',
      profileName: 'Local Two',
      error: failure,
    });
  });

  it('still reports the failure when the Profile name lookup throws', async () => {
    const handlers = new Map<string, Handler>();
    vi.mocked(ipcMain.handle).mockImplementation((channel, handler) => {
      handlers.set(channel, handler as Handler);
    });
    const registry = {
      list: vi.fn(async () => {
        throw new Error('registry unreadable');
      }),
    };
    const runtime = {
      getActiveProfileId: () => null,
      getProfileGeneration: () => 1,
      openProfile: vi.fn().mockRejectedValue(new Error('Object has been destroyed')),
    };
    registerProfileAccessIpc(
      registry as never,
      runtime as never,
      {} as never,
      windowManager as never,
    );

    expect(
      await handlers.get(ProfileAccessChannels.SELECT)?.(
        { sender: liveSender() },
        { profileId: 'local-3' },
      ),
    ).toMatchObject({ ok: false, error: { code: 'PROFILE_OPEN_FAILED' } });
    expect(accessLogs.warn).toHaveBeenCalledWith(
      'Selected Profile could not be opened',
      expect.objectContaining({ profileId: 'local-3', profileName: undefined }),
    );
  });

  it('reports the remembered key copy only for local accounts', async () => {
    const handlers = new Map<string, Handler>();
    vi.mocked(ipcMain.handle).mockImplementation((channel, handler) => {
      handlers.set(channel, handler as Handler);
    });
    const descriptor = (profileId: string, profileKind: 'local' | 'registered') => ({
      profileId,
      profileKind,
      displayName: profileId,
      avatarSeed: profileId,
      identifier: null,
      cloudBinding: null,
      lastActiveAt: 1,
      hasSnapshot: false,
    });
    const runtime = {
      getSharedResolver: () => sharedResolver,
      hasCredential: vi.fn(async () => true),
      hasRememberedKey: vi.fn(async (profileId: string) => profileId === 'local-remembered'),
      isProfileCleanupPending: vi.fn(async () => false),
    };
    const registry = {
      list: vi.fn(async () => [
        descriptor('local-remembered', 'local'),
        descriptor('local-plain', 'local'),
        descriptor('work', 'registered'),
      ]),
    };
    registerProfileAccessIpc(
      registry as never,
      runtime as never,
      {} as never,
      windowManager as never,
    );

    await expect(handlers.get(ProfileAccessChannels.LIST)?.({})).resolves.toMatchObject({
      ok: true,
      data: [
        { profileId: 'local-remembered', remembered: true },
        { profileId: 'local-plain', remembered: false },
        { profileId: 'work', remembered: false },
      ],
    });
  });

  it('creates a local account with a nickname and password', async () => {
    const handlers = new Map<string, Handler>();
    vi.mocked(ipcMain.handle).mockImplementation((channel, handler) => {
      handlers.set(channel, handler as Handler);
    });
    const runtime = {
      createLocalAccount: vi.fn(async () => ({
        profileId: 'p_aaaaaaaaaaaaaaaaaaaaaaaa',
        profileKind: 'local',
        displayName: 'Local',
        avatarSeed: 'seed',
        identifier: null,
        cloudBinding: null,
        lastActiveAt: 1,
        hasSnapshot: false,
      })),
      hasCredential: vi.fn(async () => true),
      hasRememberedKey: vi.fn(async () => false),
      getSharedResolver: () => sharedResolver,
    };
    registerProfileAccessIpc({} as never, runtime as never, {} as never, windowManager as never);

    expect(
      await handlers.get(ProfileAccessChannels.CREATE_LOCAL_ACCOUNT)?.(
        {},
        { displayName: '  Local  ', password: 'account-password' },
      ),
    ).toMatchObject({ ok: true, data: { profileKind: 'local', hasCredential: true } });
    expect(runtime.createLocalAccount).toHaveBeenCalledWith('Local', 'account-password');
  });

  it.each([
    { displayName: 'Local' },
    { displayName: 'Local', password: 'short' },
    { displayName: '', password: 'account-password' },
  ])('rejects an invalid local account creation %j', async (input) => {
    const handlers = new Map<string, Handler>();
    vi.mocked(ipcMain.handle).mockImplementation((channel, handler) => {
      handlers.set(channel, handler as Handler);
    });
    const runtime = { createLocalAccount: vi.fn() };
    registerProfileAccessIpc({} as never, runtime as never, {} as never, windowManager as never);

    expect(
      await handlers.get(ProfileAccessChannels.CREATE_LOCAL_ACCOUNT)?.({}, input),
    ).toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } });
    expect(runtime.createLocalAccount).not.toHaveBeenCalled();
  });

  it('changes the active local account password and refuses registered Profiles', async () => {
    const handlers = new Map<string, Handler>();
    vi.mocked(ipcMain.handle).mockImplementation((channel, handler) => {
      handlers.set(channel, handler as Handler);
    });
    const runtime = {
      setCurrentProfilePassword: vi
        .fn()
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(
          new ResultErrorException('只有本地账户可以设置密码', 'PROFILE_NOT_LOCAL_ACCOUNT'),
        ),
    };
    registerProfileAccessIpc({} as never, runtime as never, {} as never, windowManager as never);

    expect(
      await handlers.get(ProfileAccessChannels.PASSWORD_SET)?.(
        {},
        { currentPassword: 'old-password', newPassword: 'account-password' },
      ),
    ).toMatchObject({ ok: true });
    expect(runtime.setCurrentProfilePassword).toHaveBeenCalledWith(
      'account-password',
      'old-password',
    );
    expect(
      await handlers.get(ProfileAccessChannels.PASSWORD_SET)?.(
        {},
        { currentPassword: 'old-password', newPassword: 'account-password' },
      ),
    ).toMatchObject({ ok: false, error: { code: 'PROFILE_NOT_LOCAL_ACCOUNT' } });
    expect(await handlers.get(ProfileAccessChannels.PASSWORD_SET)?.({}, 'short')).toMatchObject({
      ok: false,
      error: { code: 'INVALID_REQUEST' },
    });
  });

  it('refuses to remove the active Profile', async () => {
    const handlers = new Map<string, Handler>();
    vi.mocked(ipcMain.handle).mockImplementation((channel, handler) => {
      handlers.set(channel, handler as Handler);
    });
    const runtime = {
      getActiveProfileId: vi.fn().mockReturnValue('profile-1'),
      removeProfile: vi.fn(),
    };

    registerProfileAccessIpc({} as never, runtime as never, {} as never, windowManager as never);
    const result = await handlers.get(ProfileAccessChannels.REMOVE)?.(
      {},
      {
        profileId: 'profile-1',
      },
    );

    expect(result).toMatchObject({ ok: false, error: { code: 'PROFILE_ACTIVE' } });
    expect(runtime.removeProfile).not.toHaveBeenCalled();
  });

  it('removes a non-active Profile and reports the deferred partition cleanup honestly', async () => {
    const handlers = new Map<string, Handler>();
    vi.mocked(ipcMain.handle).mockImplementation((channel, handler) => {
      handlers.set(channel, handler as Handler);
    });
    const runtime = {
      getActiveProfileId: vi.fn().mockReturnValue(null),
      removeProfile: vi.fn().mockResolvedValue({ partitionRemoved: false }),
    };

    registerProfileAccessIpc({} as never, runtime as never, {} as never, windowManager as never);
    const result = await handlers.get(ProfileAccessChannels.REMOVE)?.(
      {},
      {
        profileId: 'profile-2',
      },
    );

    expect(result).toMatchObject({
      ok: true,
      data: { state: 'removed-partition-pending' },
    });
    // No unsynced rows were reported, so the guard forwards an empty
    // confirmation and the deferred-partition wording is unchanged.
    expect(runtime.removeProfile).toHaveBeenCalledWith('profile-2', {
      confirmPendingUploads: undefined,
    });
  });

  it('reports a completed removal without pretending the partition is still owed', async () => {
    const handlers = new Map<string, Handler>();
    vi.mocked(ipcMain.handle).mockImplementation((channel, handler) => {
      handlers.set(channel, handler as Handler);
    });
    const runtime = {
      getActiveProfileId: vi.fn().mockReturnValue(null),
      removeProfile: vi.fn().mockResolvedValue({ partitionRemoved: true }),
    };

    registerProfileAccessIpc({} as never, runtime as never, {} as never, windowManager as never);
    expect(
      await handlers.get(ProfileAccessChannels.REMOVE)?.({}, { profileId: 'profile-2' }),
    ).toMatchObject({ ok: true, data: { state: 'removed' } });
  });

  it('classifies a locked partition without exposing the system path or message', async () => {
    const handlers = new Map<string, Handler>();
    vi.mocked(ipcMain.handle).mockImplementation((channel, handler) => {
      handlers.set(channel, handler as Handler);
    });
    const runtime = {
      getActiveProfileId: vi.fn().mockReturnValue(null),
      removeProfile: vi.fn().mockRejectedValue(
        new ProfileCleanupError(
          'partition-directory',
          Object.assign(new Error('EPERM: operation not permitted, rmdir C:\\Users\\x'), {
            code: 'EPERM',
          }),
        ),
      ),
    };

    registerProfileAccessIpc({} as never, runtime as never, {} as never, windowManager as never);
    const result = await handlers.get(ProfileAccessChannels.REMOVE)?.(
      {},
      { profileId: 'profile-2' },
    );

    expect(result).toMatchObject({
      ok: false,
      error: { code: 'PROFILE_REMOVE_IN_USE', message: expect.any(String) },
    });
    const message = (result as { error: { message: string } }).error.message;
    expect(message).not.toContain('EPERM');
    expect(message).not.toContain('C:');
    expect(accessLogs.error).toHaveBeenCalledWith(
      'Profile removal failed',
      expect.objectContaining({
        profileId: 'profile-2',
        stage: 'partition-directory',
        category: 'IN_USE',
        systemCode: 'EPERM',
      }),
    );
  });

  it('hides a Profile whose deletion is already pending from the login list', async () => {
    const handlers = new Map<string, Handler>();
    vi.mocked(ipcMain.handle).mockImplementation((channel, handler) => {
      handlers.set(channel, handler as Handler);
    });
    const descriptor = (profileId: string) => ({
      profileId,
      profileKind: 'registered' as const,
      displayName: profileId,
      avatarSeed: profileId,
      identifier: null,
      cloudBinding: null,
      lastActiveAt: 1,
      hasSnapshot: false,
    });
    const runtime = {
      getSharedResolver: () => sharedResolver,
      hasCredential: vi.fn(async () => false),
      hasRememberedKey: vi.fn(async () => false),
      isProfileCleanupPending: vi.fn(async (profileId: string) => profileId === 'doomed'),
    };
    const registry = { list: vi.fn(async () => [descriptor('doomed'), descriptor('healthy')]) };
    registerProfileAccessIpc(
      registry as never,
      runtime as never,
      {} as never,
      windowManager as never,
    );

    const result = await handlers.get(ProfileAccessChannels.LIST)?.({});
    expect(result).toMatchObject({ ok: true, data: [{ profileId: 'healthy' }] });
    expect((result as { data: unknown[] }).data).toHaveLength(1);
  });

  describe('automatic entry preference (#926)', () => {
    const descriptor = (profileId: string, profileKind: 'local' | 'registered') => ({
      profileId,
      profileKind,
      displayName: profileId,
      avatarSeed: profileId,
      identifier: null,
      cloudBinding: null,
      lastActiveAt: 1,
      hasSnapshot: false,
    });
    const profiles = [
      descriptor('local-remembered', 'local'),
      descriptor('local-plain', 'local'),
      descriptor('work', 'registered'),
    ];
    const runtime = {
      hasRememberedKey: vi.fn(async (profileId: string) => profileId === 'local-remembered'),
      getSharedResolver: () => sharedResolver,
      isProfileCleanupPending: vi.fn(async () => false),
    };
    const registry = { list: vi.fn(async () => profiles) };

    function mount() {
      const handlers = new Map<string, Handler>();
      vi.mocked(ipcMain.handle).mockImplementation((channel, handler) => {
        handlers.set(channel, handler as Handler);
      });
      const preferenceFile = path.join(os.tmpdir(), `memoflow-auto-enter-${randomUUID()}.json`);
      registerProfileAccessIpc(
        registry as never,
        runtime as never,
        {} as never,
        windowManager as never,
        undefined,
        new ProfileAutoEnterPreference(preferenceFile),
      );
      return { handlers, preferenceFile };
    }

    it('offers only accounts that can already enter without a password', async () => {
      const { handlers } = mount();

      await expect(handlers.get(ProfileAccessChannels.AUTO_ENTER_GET)?.({})).resolves.toMatchObject(
        {
          ok: true,
          data: {
            profileId: null,
            suppressed: false,
            candidates: [
              { profileId: 'local-remembered', profileKind: 'local' },
              { profileId: 'work', profileKind: 'registered' },
            ],
          },
        },
      );
    });

    it('never auto-enters an account whose deletion is pending', async () => {
      const { handlers } = mount();
      runtime.isProfileCleanupPending.mockImplementation(
        async (profileId: string) => profileId === 'local-remembered',
      );

      await expect(handlers.get(ProfileAccessChannels.AUTO_ENTER_GET)?.({})).resolves.toMatchObject(
        {
          ok: true,
          data: { candidates: [{ profileId: 'work', profileKind: 'registered' }] },
        },
      );
      runtime.isProfileCleanupPending.mockImplementation(async () => false);
    });

    it('stores an eligible target and refuses a local account without remembered material', async () => {
      const { handlers, preferenceFile } = mount();

      await expect(
        handlers.get(ProfileAccessChannels.AUTO_ENTER_SET)?.({}, { profileId: 'local-plain' }),
      ).resolves.toMatchObject({ ok: false, error: { code: 'AUTO_ENTER_INELIGIBLE' } });
      expect(new ProfileAutoEnterPreference(preferenceFile).get()).toBeNull();

      await expect(
        handlers.get(ProfileAccessChannels.AUTO_ENTER_SET)?.({}, { profileId: 'work' }),
      ).resolves.toMatchObject({ ok: true, data: { profileId: 'work' } });
      // The choice is device-local and survives the next process start.
      expect(new ProfileAutoEnterPreference(preferenceFile).get()).toBe('work');

      await expect(
        handlers.get(ProfileAccessChannels.AUTO_ENTER_SET)?.({}, { profileId: null }),
      ).resolves.toMatchObject({ ok: true, data: { profileId: null } });
      expect(new ProfileAutoEnterPreference(preferenceFile).get()).toBeNull();
    });

    it('rejects a malformed update and does not imagine a preference without a store', async () => {
      const { handlers } = mount();
      await expect(
        handlers.get(ProfileAccessChannels.AUTO_ENTER_SET)?.({}, { profileId: '' }),
      ).resolves.toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } });

      const bare = new Map<string, Handler>();
      vi.mocked(ipcMain.handle).mockImplementation((channel, handler) => {
        bare.set(channel, handler as Handler);
      });
      registerProfileAccessIpc(
        registry as never,
        runtime as never,
        {} as never,
        windowManager as never,
      );
      await expect(
        bare.get(ProfileAccessChannels.AUTO_ENTER_SET)?.({}, { profileId: 'work' }),
      ).resolves.toMatchObject({ ok: false, error: { code: 'SERVICE_UNAVAILABLE' } });
    });

    // Kept last: a sign-out marker is process memory for the rest of this launch.
    it('reports the launch marker after a sign-out so the gate does not bounce back', async () => {
      const { handlers } = mount();
      suppressProfileAutoEnterForLaunch();

      await expect(handlers.get(ProfileAccessChannels.AUTO_ENTER_GET)?.({})).resolves.toMatchObject(
        { ok: true, data: { suppressed: true } },
      );
    });
  });
});
