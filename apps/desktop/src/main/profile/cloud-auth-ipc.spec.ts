import { EventEmitter } from 'node:events';
import { ipcMain } from 'electron';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CloudAuthChannels } from '@memoflow/desktop-contracts';
import { ok, ResultErrorException } from '@memoflow/transport-contracts/result';
import { registerCloudAuthIpc } from './cloud-auth-ipc';
import { isProfileAutoEnterSuppressed } from './profile-auto-enter-suppression';

vi.mock('../utils/api-config', () => ({
  getApiBaseUrl: () => 'https://api.memo.test/api/v1',
}));

type Handler = (_event: unknown, input?: never) => unknown;

function registerFixture() {
  const handlers = new Map<string, Handler>();
  vi.mocked(ipcMain.handle).mockImplementation((channel, handler) => {
    handlers.set(channel, handler as Handler);
  });
  const registry = {
    getActiveProfile: vi.fn().mockResolvedValue({ profileId: 'profile-1' }),
  };
  const runtime = {
    disableCloudSync: vi.fn(),
    runExclusive: <T>(fn: () => Promise<T>) => fn(),
    getActiveProfileDescriptorSync: vi.fn(() => ({
      profileId: 'profile-1',
      profileKind: 'registered',
      cloudBinding: { cloudAccountId: 'account-1' },
    })),
    getActiveProfileId: vi.fn(() => 'profile-cloud'),
    getProfileGeneration: vi.fn(() => 7),
    getActiveProfileResolver: vi.fn(() => ({ mainWindowStatePath: '/main-window.json' })),
    deactivateProfile: vi.fn().mockResolvedValue(undefined),
    signOutActiveProfile: vi.fn(
      async (
        invalidate: (descriptor: { profileId: string; profileKind: string }) => Promise<void>,
      ) => {
        await invalidate({ profileId: 'profile-1', profileKind: 'registered' });
      },
    ),
  };
  const sessions = {
    load: vi.fn(),
    remove: vi.fn(),
  };
  const cloudConnection = {
    begin: vi.fn().mockResolvedValue(ok({ attemptId: '8c7e083e-1b4c-42e6-901f-979d9a7b8b32' })),
    getCurrent: vi.fn().mockReturnValue(ok(null)),
    getStatus: vi.fn().mockReturnValue(ok({ attemptId: '8c7e083e-1b4c-42e6-901f-979d9a7b8b32' })),
    cancel: vi.fn().mockReturnValue(ok(undefined)),
    clearForProfile: vi.fn(),
    cancelForProfile: vi.fn(),
  };
  const signIn = {
    signIn: vi.fn().mockResolvedValue(ok({ profileId: 'profile-cloud' })),
    signUp: vi.fn().mockResolvedValue(ok({ profileId: 'profile-cloud' })),
    openPasswordRecovery: vi.fn().mockResolvedValue(ok(undefined)),
  };
  const githubSignIn = {
    dispose: vi.fn(),
    begin: vi.fn().mockResolvedValue(ok({ attemptId: '8c7e083e-1b4c-42e6-901f-979d9a7b8b32' })),
    getStatus: vi.fn().mockReturnValue(ok(null)),
    cancel: vi.fn().mockReturnValue(ok(undefined)),
    reopen: vi.fn().mockResolvedValue(ok(null)),
    copyLink: vi.fn().mockReturnValue(ok(undefined)),
  };
  const windowManager = {
    isProfileAccessWindow: vi.fn(() => true),
    isActiveProfileWindow: vi.fn(() => true),
    isMainWindowForProfile: vi.fn(() => false),
    transitionToMainWindow: vi.fn(async () => true),
  };
  registerCloudAuthIpc(
    registry as never,
    runtime as never,
    sessions as never,
    {
      clearSession: async (profileId: string) => {
        const stored = await sessions.load(profileId);
        await sessions.remove(profileId);
        await runtime.disableCloudSync();
        return stored;
      },
    },
    cloudConnection as never,
    signIn as never,
    githubSignIn as never,
    windowManager as never,
  );
  return { handlers, runtime, sessions, cloudConnection, signIn, githubSignIn, windowManager };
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

describe('registerCloudAuthIpc', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it('registers only session, disconnect, and cloud connection channels', () => {
    const { handlers } = registerFixture();

    expect([...handlers.keys()].sort()).toEqual([...Object.values(CloudAuthChannels)].sort());
    expect(Object.keys(CloudAuthChannels)).toEqual([
      'ACCOUNT_SECURITY',
      'SIGN_OUT',
      'SIGN_OUT_ACCOUNT',
      'SESSION',
      'SIGN_IN',
      'SIGN_UP',
      'FORGOT_PASSWORD',
      'GITHUB_SIGN_IN_BEGIN',
      'GITHUB_SIGN_IN_STATUS',
      'GITHUB_SIGN_IN_CANCEL',
      'GITHUB_SIGN_IN_REOPEN',
      'GITHUB_SIGN_IN_COPY_LINK',
      'CLOUD_CONNECTION_BEGIN',
      'CLOUD_CONNECTION_CURRENT',
      'CLOUD_CONNECTION_STATUS',
      'CLOUD_CONNECTION_CANCEL',
    ]);
  });

  it('validates security requests and refuses a local Profile before contacting the cloud', async () => {
    const { handlers, runtime } = registerFixture();
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const invoke = handlers.get(CloudAuthChannels.ACCOUNT_SECURITY)!;
    expect(
      await invoke({}, {
        action: 'delete-account',
        password: 'password',
        confirmation: 'delete',
      } as never),
    ).toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } });
    runtime.getActiveProfileDescriptorSync.mockReturnValue({
      profileId: 'profile-1',
      profileKind: 'local',
    } as never);
    expect(await invoke({}, { action: 'sessions' } as never)).toMatchObject({
      ok: false,
      error: { code: 'PROFILE_CHANGED' },
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('keeps local data and the session when the cloud rejects permanent deletion', async () => {
    const { handlers, runtime, sessions, cloudConnection } = registerFixture();
    sessions.load.mockResolvedValue({ token: 'test-only-token' });
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            code: 'INVALID_PASSWORD',
            message: 'Wrong password',
          }),
          {
            status: 400,
          },
        ),
      ),
    );
    expect(
      await handlers.get(CloudAuthChannels.ACCOUNT_SECURITY)!({}, {
        action: 'delete-account',
        password: 'incorrect-password',
        confirmation: 'DELETE',
      } as never),
    ).toMatchObject({ ok: false, error: { code: 'INVALID_PASSWORD' } });
    expect(runtime.signOutActiveProfile).toHaveBeenCalledOnce();
    expect(sessions.remove).not.toHaveBeenCalled();
    expect(cloudConnection.cancelForProfile).not.toHaveBeenCalled();
    expect(isProfileAutoEnterSuppressed()).toBe(false);
  });

  it.each([
    ['an empty success body', () => new Response(null, { status: 200 })],
    ['a non-JSON success body', () => new Response('upstream unavailable', { status: 200 })],
    ['an empty error body', () => new Response(null, { status: 502 })],
  ])('returns a coded failure without parser text for %s', async (_label, response) => {
    const { handlers, sessions } = registerFixture();
    sessions.load.mockResolvedValue({ token: 'test-only-token' });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response()));

    const result = (await handlers.get(CloudAuthChannels.ACCOUNT_SECURITY)!({}, {
      action: 'sessions',
    } as never)) as { ok: boolean; error: { code: string; message: string } };

    expect(result).toMatchObject({
      ok: false,
      error: { code: 'ACCOUNT_SECURITY_FAILED' },
    });
    expect(result.error.message).toMatch(/服务返回异常|账户安全操作失败/);
    expect(result.error.message).not.toMatch(/JSON|Unexpected|SyntaxError/i);
  });

  it('deletes remotely before the unified local sign-out and cancels pending authentication', async () => {
    const { handlers, runtime, sessions, cloudConnection } = registerFixture();
    sessions.load.mockResolvedValue({ token: 'test-only-token' });
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response(JSON.stringify({ status: true }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    expect(
      await handlers.get(CloudAuthChannels.ACCOUNT_SECURITY)!({}, {
        action: 'delete-account',
        password: 'current-password',
        confirmation: 'DELETE',
      } as never),
    ).toMatchObject({ ok: true });
    expect(runtime.signOutActiveProfile).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.memo.test/api/auth/account-security/delete-account',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          password: 'current-password',
          confirmation: 'DELETE',
        }),
      }),
    );
    expect(isProfileAutoEnterSuppressed()).toBe(true);
    expect(sessions.remove).toHaveBeenCalledWith('profile-1');
    expect(cloudConnection.cancelForProfile).toHaveBeenCalledWith('profile-1');
  });

  it('forwards verification and password mutation requests without the IPC action field', async () => {
    const { handlers, sessions } = registerFixture();
    sessions.load.mockResolvedValue({ token: 'test-only-token' });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            challengeId: '00000000-0000-4000-8000-000000000000',
            retryAfterSeconds: 60,
            expiresInSeconds: 600,
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ verificationToken: 'g'.repeat(43) }), {
          status: 200,
        }),
      )
      .mockResolvedValueOnce(new Response(JSON.stringify({ status: true }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const invoke = handlers.get(CloudAuthChannels.ACCOUNT_SECURITY)!;

    await invoke({}, {
      action: 'request-verification',
      purpose: 'change-password',
    } as never);
    await invoke({}, {
      action: 'verify-email-code',
      purpose: 'change-password',
      challengeId: '00000000-0000-4000-8000-000000000000',
      code: '123456',
    } as never);
    await invoke({}, {
      action: 'change-password',
      currentPassword: 'current-password',
      newPassword: 'new-password',
      verificationToken: 'g'.repeat(43),
    } as never);

    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      'https://api.memo.test/api/auth/account-security/request-verification',
      expect.objectContaining({
        body: JSON.stringify({ purpose: 'change-password' }),
      }),
    );
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      'https://api.memo.test/api/auth/account-security/verify-email-code',
      expect.objectContaining({
        body: JSON.stringify({
          purpose: 'change-password',
          challengeId: '00000000-0000-4000-8000-000000000000',
          code: '123456',
        }),
      }),
    );
    expect(fetchMock).toHaveBeenNthCalledWith(
      3,
      'https://api.memo.test/api/auth/account-security/change-password',
      expect.objectContaining({
        body: JSON.stringify({
          currentPassword: 'current-password',
          newPassword: 'new-password',
          verificationToken: 'g'.repeat(43),
        }),
      }),
    );

    expect(
      await invoke({}, {
        action: 'verify-email-code',
        purpose: 'change-password',
        challengeId: '00000000-0000-4000-8000-000000000000',
        code: '12345',
      } as never),
    ).toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('forwards a valid sign-in to the cloud sign-in service and rejects malformed input', async () => {
    const { handlers, signIn } = registerFixture();

    expect(
      await handlers.get(CloudAuthChannels.SIGN_IN)?.({ sender: liveSender() }, {
        email: 'person@example.com',
        password: 'cloud-password',
        remember: true,
      } as never),
    ).toEqual({ ok: true, data: { profileId: 'profile-cloud' } });
    expect(signIn.signIn).toHaveBeenCalledWith(
      {
        email: 'person@example.com',
        password: 'cloud-password',
        remember: true,
      },
      expect.any(AbortSignal),
      7,
    );

    expect(
      await handlers.get(CloudAuthChannels.SIGN_IN)?.({}, {
        email: 'not-an-email',
        password: '',
        remember: true,
      } as never),
    ).toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } });
    expect(signIn.signIn).toHaveBeenCalledTimes(1);
  });

  it('commits the opened Profile and its window transition in the main process', async () => {
    const { handlers, signIn, windowManager } = registerFixture();
    const sender = liveSender();

    expect(
      await handlers.get(CloudAuthChannels.SIGN_IN)?.({ sender }, {
        email: 'person@example.com',
        password: 'cloud-password',
        remember: true,
      } as never),
    ).toEqual({ ok: true, data: { profileId: 'profile-cloud' } });

    expect(signIn.signIn).toHaveBeenCalledWith(expect.anything(), expect.any(AbortSignal), 7);
    expect(windowManager.transitionToMainWindow).toHaveBeenCalledWith(
      'profile-cloud',
      '/main-window.json',
    );
  });

  it('discards a credential sign-in that finishes after its identity window closed', async () => {
    const { handlers, signIn, runtime, windowManager } = registerFixture();
    const sender = liveSender();
    signIn.signIn.mockImplementation(async () => {
      // The network and Profile activation outlive the renderer that started it.
      sender.destroy();
      return ok({ profileId: 'profile-cloud' });
    });

    expect(
      await handlers.get(CloudAuthChannels.SIGN_IN)?.({ sender }, {
        email: 'person@example.com',
        password: 'cloud-password',
        remember: true,
      } as never),
    ).toMatchObject({ ok: false, error: { code: 'SIGN_IN_CANCELLED' } });

    expect(windowManager.transitionToMainWindow).not.toHaveBeenCalled();
    // The late activation is rolled back instead of becoming a background account.
    expect(runtime.deactivateProfile).toHaveBeenCalledOnce();
  });

  it('only accepts sign-in from the identity window', async () => {
    const { handlers, signIn, windowManager } = registerFixture();
    windowManager.isProfileAccessWindow.mockReturnValue(false);

    expect(
      await handlers.get(CloudAuthChannels.SIGN_IN)?.({ sender: liveSender() }, {
        email: 'person@example.com',
        password: 'cloud-password',
        remember: true,
      } as never),
    ).toMatchObject({ ok: false, error: { code: 'UNAVAILABLE' } });
    expect(signIn.signIn).not.toHaveBeenCalled();
  });

  it('starts the GitHub attempt without an origin Profile and opens the recovery page', async () => {
    const { handlers, githubSignIn, signIn } = registerFixture();

    await handlers.get(CloudAuthChannels.GITHUB_SIGN_IN_BEGIN)?.({}, {
      remember: false,
    } as never);
    expect(githubSignIn.begin).toHaveBeenCalledWith({ remember: false }, 7);

    await handlers.get(CloudAuthChannels.FORGOT_PASSWORD)?.({});
    expect(signIn.openPasswordRecovery).toHaveBeenCalled();
  });

  it('commits a completed browser authorization to the main window', async () => {
    const { handlers, githubSignIn, windowManager } = registerFixture();
    githubSignIn.getStatus.mockReturnValue(
      ok({ status: 'connected', result: { profileId: 'profile-cloud' } }) as never,
    );

    expect(
      await handlers.get(CloudAuthChannels.GITHUB_SIGN_IN_STATUS)?.({ sender: liveSender() }, {
        attemptId: '8c7e083e-1b4c-42e6-901f-979d9a7b8b32',
      } as never),
    ).toMatchObject({ ok: true, data: { status: 'connected' } });
    expect(windowManager.transitionToMainWindow).toHaveBeenCalledWith(
      'profile-cloud',
      '/main-window.json',
    );

    // A poll that overlaps the transition must not roll the same Profile back.
    windowManager.isMainWindowForProfile.mockReturnValue(true);
    await handlers.get(CloudAuthChannels.GITHUB_SIGN_IN_STATUS)?.({ sender: liveSender() }, {
      attemptId: '8c7e083e-1b4c-42e6-901f-979d9a7b8b32',
    } as never);
    expect(windowManager.transitionToMainWindow).toHaveBeenCalledOnce();
  });

  it('abandons a browser login whenever its identity window closes', async () => {
    const { handlers, githubSignIn } = registerFixture();
    const sender = Object.assign(new EventEmitter(), {
      isDestroyed: () => false,
    });
    await handlers.get(CloudAuthChannels.GITHUB_SIGN_IN_BEGIN)?.({ sender }, {
      remember: true,
    } as never);
    githubSignIn.getStatus.mockReturnValue(ok({ status: 'awaiting_authorization' }) as never);
    sender.emit('destroyed');
    expect(githubSignIn.dispose).toHaveBeenCalledTimes(1);
    await handlers.get(CloudAuthChannels.GITHUB_SIGN_IN_BEGIN)?.({ sender }, {
      remember: true,
    } as never);
    githubSignIn.getStatus.mockReturnValue(ok({ status: 'connecting_profile' }) as never);
    sender.emit('destroyed');
    expect(githubSignIn.dispose).toHaveBeenCalledTimes(2);
  });

  it.each([
    CloudAuthChannels.GITHUB_SIGN_IN_REOPEN,
    CloudAuthChannels.GITHUB_SIGN_IN_COPY_LINK,
    CloudAuthChannels.GITHUB_SIGN_IN_CANCEL,
    CloudAuthChannels.GITHUB_SIGN_IN_STATUS,
  ])('rejects arbitrary browser targets supplied over %s', async (channel) => {
    const { handlers, githubSignIn } = registerFixture();
    expect(
      await handlers.get(channel)?.({}, {
        attemptId: '8c7e083e-1b4c-42e6-901f-979d9a7b8b32',
        url: 'https://evil.test',
      } as never),
    ).toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } });
    expect(githubSignIn.reopen).not.toHaveBeenCalled();
    expect(githubSignIn.copyLink).not.toHaveBeenCalled();
  });

  it('never returns a remembered session while the local runtime is locked', async () => {
    const { handlers, runtime, sessions } = registerFixture();
    runtime.getActiveProfileDescriptorSync.mockReturnValue(null as never);
    expect(await handlers.get(CloudAuthChannels.SESSION)?.({})).toEqual({
      ok: true,
      data: { account: null, session: null },
    });
    expect(sessions.load).not.toHaveBeenCalled();
  });

  it('does not sign out a different Profile when a queued request outlives a switch', async () => {
    const { handlers, runtime, sessions } = registerFixture();
    runtime.runExclusive = async (fn) => {
      runtime.getActiveProfileDescriptorSync.mockReturnValue({
        profileId: 'profile-2',
        cloudBinding: { cloudAccountId: 'account-2' },
      });
      return fn();
    };
    expect(await handlers.get(CloudAuthChannels.SIGN_OUT)?.({})).toMatchObject({
      ok: false,
      error: { code: 'PROFILE_CHANGED' },
    });
    expect(sessions.remove).not.toHaveBeenCalled();
  });

  it('refuses to sign out the active account from a window that does not own it', async () => {
    const { handlers, runtime, windowManager } = registerFixture();
    windowManager.isActiveProfileWindow.mockReturnValue(false);

    expect(
      await handlers.get(CloudAuthChannels.SIGN_OUT_ACCOUNT)?.({ sender: liveSender() }),
    ).toMatchObject({ ok: false, error: { code: 'PROFILE_CHANGED' } });
    expect(runtime.signOutActiveProfile).not.toHaveBeenCalled();
  });

  it('refuses permanent account deletion from a renderer that does not own the active Profile', async () => {
    const { handlers, runtime, windowManager } = registerFixture();
    windowManager.isActiveProfileWindow.mockReturnValue(false);
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    expect(
      await handlers.get(CloudAuthChannels.ACCOUNT_SECURITY)!({ sender: liveSender() }, {
        action: 'delete-account',
        password: 'password',
        confirmation: 'DELETE',
      } as never),
    ).toMatchObject({ ok: false, error: { code: 'PROFILE_CHANGED' } });
    expect(runtime.signOutActiveProfile).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('disconnects cloud sync without locking the local Profile', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 200 })));
    const { handlers, runtime, sessions, cloudConnection } = registerFixture();
    sessions.load.mockResolvedValue({ token: 'token-1' });

    await handlers.get(CloudAuthChannels.SIGN_OUT)?.({});

    expect(fetch).toHaveBeenCalledWith(
      'https://api.memo.test/api/auth/sign-out',
      expect.objectContaining({
        headers: expect.objectContaining({ authorization: 'Bearer token-1' }),
      }),
    );
    expect(sessions.remove).toHaveBeenCalledWith('profile-1');
    expect(runtime.disableCloudSync).toHaveBeenCalledOnce();
    expect(cloudConnection.clearForProfile).toHaveBeenCalledWith('profile-1');
  });

  it('forwards recoverable cloud connection lifecycle operations', async () => {
    const { handlers, cloudConnection } = registerFixture();

    await handlers.get(CloudAuthChannels.CLOUD_CONNECTION_BEGIN)?.({}, {
      intent: 'add_account',
    } as never);
    await handlers.get(CloudAuthChannels.CLOUD_CONNECTION_CURRENT)?.({});
    await handlers.get(CloudAuthChannels.CLOUD_CONNECTION_STATUS)?.({}, {
      attemptId: '8c7e083e-1b4c-42e6-901f-979d9a7b8b32',
    } as never);
    await handlers.get(CloudAuthChannels.CLOUD_CONNECTION_CANCEL)?.({}, {
      attemptId: '8c7e083e-1b4c-42e6-901f-979d9a7b8b32',
    } as never);

    expect(cloudConnection.begin).toHaveBeenCalledOnce();
    expect(cloudConnection.getCurrent).toHaveBeenCalledOnce();
    expect(cloudConnection.getStatus).toHaveBeenCalledWith('8c7e083e-1b4c-42e6-901f-979d9a7b8b32');
    expect(cloudConnection.cancel).toHaveBeenCalledWith('8c7e083e-1b4c-42e6-901f-979d9a7b8b32');
  });

  it('finishes local sign-out even when remote revocation does not respond', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => new Promise<Response>(() => undefined)),
    );
    const { handlers, sessions, runtime } = registerFixture();
    sessions.load.mockResolvedValue({ token: 'token-1' });
    let finished = false;
    void Promise.resolve(handlers.get(CloudAuthChannels.SIGN_OUT)?.({})).then(() => {
      finished = true;
    });
    await vi.waitFor(() => expect(finished).toBe(true), { timeout: 200 });
    expect(sessions.remove).toHaveBeenCalledWith('profile-1');
    expect(runtime.disableCloudSync).toHaveBeenCalledOnce();
  });

  it('signs out the active account through the runtime and invalidates its cloud session first', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 200 })));
    const { handlers, runtime, sessions, cloudConnection } = registerFixture();
    sessions.load.mockResolvedValue({ token: 'token-1' });

    expect(await handlers.get(CloudAuthChannels.SIGN_OUT_ACCOUNT)?.({})).toEqual({
      ok: true,
      data: null,
    });

    expect(runtime.signOutActiveProfile).toHaveBeenCalledWith(expect.any(Function), {
      confirmPendingUploads: undefined,
      expectedProfileId: 'profile-1',
    });
    expect(cloudConnection.cancelForProfile).toHaveBeenCalledWith('profile-1');
    expect(cloudConnection.clearForProfile).toHaveBeenCalledWith('profile-1');
    expect(sessions.remove).toHaveBeenCalledWith('profile-1');
    // #926: the gate this sign-out returns to must not enter again in this launch.
    expect(isProfileAutoEnterSuppressed()).toBe(true);
    expect(fetch).toHaveBeenCalledWith(
      'https://api.memo.test/api/auth/sign-out',
      expect.objectContaining({
        headers: expect.objectContaining({ authorization: 'Bearer token-1' }),
      }),
    );
  });

  it('never touches a cloud session when signing out a local account', async () => {
    const { handlers, runtime, sessions, cloudConnection } = registerFixture();
    runtime.signOutActiveProfile.mockImplementation(
      async (
        invalidate: (descriptor: { profileId: string; profileKind: string }) => Promise<void>,
      ) => {
        await invalidate({ profileId: 'profile-1', profileKind: 'local' });
      },
    );

    expect(await handlers.get(CloudAuthChannels.SIGN_OUT_ACCOUNT)?.({})).toEqual({
      ok: true,
      data: null,
    });

    expect(cloudConnection.cancelForProfile).toHaveBeenCalledWith('profile-1');
    expect(sessions.load).not.toHaveBeenCalled();
    expect(sessions.remove).not.toHaveBeenCalled();
  });

  it('surfaces a partial removal so the renderer can leave the dead workspace', async () => {
    const { handlers, runtime } = registerFixture();
    runtime.signOutActiveProfile.mockRejectedValue(
      new ResultErrorException('无法删除本地数据', 'SIGN_OUT_PARTIAL'),
    );

    expect(await handlers.get(CloudAuthChannels.SIGN_OUT_ACCOUNT)?.({})).toEqual({
      ok: false,
      error: { code: 'SIGN_OUT_PARTIAL', message: '无法删除本地数据' },
    });
  });

  it('reports PROFILE_NOT_ACTIVE when no account is signed in', async () => {
    const { handlers, runtime } = registerFixture();
    runtime.signOutActiveProfile.mockRejectedValue(
      new ResultErrorException('当前没有已登录的账号', 'PROFILE_NOT_ACTIVE'),
    );

    expect(await handlers.get(CloudAuthChannels.SIGN_OUT_ACCOUNT)?.({})).toMatchObject({
      ok: false,
      error: { code: 'PROFILE_NOT_ACTIVE' },
    });
  });

  it('surfaces the pending upload count and forwards explicit confirmation', async () => {
    const { handlers, runtime } = registerFixture();
    runtime.signOutActiveProfile.mockRejectedValueOnce(
      new ResultErrorException(
        '有 3 条改动尚未同步，删除将永久丢失',
        'PROFILE_SYNC_PENDING',
        undefined,
        { pendingCount: 3 },
      ),
    );

    expect(await handlers.get(CloudAuthChannels.SIGN_OUT_ACCOUNT)?.({}, {} as never)).toMatchObject(
      {
        ok: false,
        error: { code: 'PROFILE_SYNC_PENDING', context: { pendingCount: 3 } },
      },
    );
    expect(runtime.signOutActiveProfile).toHaveBeenLastCalledWith(expect.any(Function), {
      confirmPendingUploads: undefined,
      expectedProfileId: 'profile-1',
    });

    expect(
      await handlers.get(CloudAuthChannels.SIGN_OUT_ACCOUNT)?.({}, {
        confirmPendingUploads: true,
      } as never),
    ).toEqual({ ok: true, data: null });
    expect(runtime.signOutActiveProfile).toHaveBeenLastCalledWith(expect.any(Function), {
      confirmPendingUploads: true,
      expectedProfileId: 'profile-1',
    });
  });
});
