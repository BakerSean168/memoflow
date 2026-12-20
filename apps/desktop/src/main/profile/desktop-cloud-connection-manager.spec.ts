import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProfileDescriptor } from './profile-registry';
import { DesktopCloudConnectionManager } from './desktop-cloud-connection-manager';

const cloudLogs = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn() }));
vi.mock('@memoflow/utils/logger', () => ({ createLogger: () => cloudLogs }));

vi.mock('../utils/api-config', () => ({ getApiBaseUrl: () => 'https://memo.test/api/v1' }));

function profile(cloudAccountId: string | null): ProfileDescriptor {
  return {
    profileId: 'profile-1',
    profileKind: cloudAccountId ? 'registered' : 'guest',
    localOwnerId: cloudAccountId ?? 'guest-1',
    displayName: 'Profile',
    avatarSeed: 'seed',
    keyEnvelopeId: 'key-1',
    identifier: cloudAccountId ? 'user@example.com' : null,
    cloudBinding: cloudAccountId ? { cloudAccountId, boundAt: 1, lastValidatedAt: null } : null,
    lastActiveAt: 1,
    createdAt: 1,
    hasSnapshot: false,
    lastSnapshotVersion: null,
    lastSnapshotHydratedAt: null,
    status: 'ready',
  };
}

const stored = {
  token: 'token-1',
  sessionId: 'session-1',
  account: { id: 'account-1', email: 'user@example.com', name: 'User', emailVerified: true },
  expiresAt: '2030-01-01T00:00:00.000Z',
};

function runtimeFixture() {
  return {
    getActiveProfileDescriptorSync: vi.fn<() => ProfileDescriptor | null>(() =>
      profile('account-1'),
    ),
    getActiveProfileId: () => 'profile-1',
    enableCloudSync: vi.fn(),
    disableCloudSync: vi.fn(),
  };
}

function remoteSession() {
  return new Response(
    JSON.stringify({
      session: { id: 'session-2', expiresAt: '2031-01-01T00:00:00.000Z' },
      user: { id: 'account-1', email: 'user@example.com', name: 'User', emailVerified: true },
    }),
  );
}

function deferredResponse() {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

describe('DesktopCloudConnectionManager', () => {
  afterEach(() => {
    vi.useRealTimers();
    cloudLogs.warn.mockClear();
  });

  it('records only safe stage/type when activation fails with a secret-bearing error', async () => {
    const sessions = { load: vi.fn().mockResolvedValue(stored), refresh: vi.fn() };
    const runtime = runtimeFixture();
    runtime.enableCloudSync.mockRejectedValueOnce(new Error('Bearer hidden-session-jwt'));
    const manager = new DesktopCloudConnectionManager(
      sessions as never,
      runtime as never,
      vi.fn(async () => remoteSession()),
    );
    await expect(manager.restore(profile('account-1'))).resolves.toBe('OFFLINE');
    expect(cloudLogs.warn).toHaveBeenCalledWith('Cloud connection restore unsuccessful', {
      stage: 'power_sync_activation',
      errorType: 'Error',
    });
    expect(JSON.stringify(cloudLogs.warn.mock.calls)).not.toContain('hidden-session-jwt');
  });
  it('records the sanitized transport code and attempted path when the session request fails', async () => {
    const sessions = { load: vi.fn().mockResolvedValue(stored), refresh: vi.fn() };
    const runtime = runtimeFixture();
    const fetchImpl = vi.fn().mockRejectedValue(
      Object.assign(new TypeError('fetch failed'), {
        cause: Object.assign(new Error('getaddrinfo ENOTFOUND memo.test'), {
          code: 'ENOTFOUND',
        }),
      }),
    );
    const manager = new DesktopCloudConnectionManager(
      sessions as never,
      runtime as never,
      fetchImpl,
    );

    await expect(manager.restore(profile('account-1'))).resolves.toBe('OFFLINE');
    expect(cloudLogs.warn).toHaveBeenCalledWith('Cloud connection restore unsuccessful', {
      stage: 'remote_session',
      errorType: 'TypeError',
      errorCode: 'ENOTFOUND',
      requestPath: 'auth/get-session',
    });
    const logged = JSON.stringify(cloudLogs.warn.mock.calls);
    expect(logged).not.toContain('memo.test');
    expect(logged).not.toContain('token-1');
  });

  it('keeps a local session write failure out of the remote request stage', async () => {
    const sessions = {
      load: vi.fn().mockResolvedValue(stored),
      refresh: vi.fn().mockRejectedValue(new Error('本机安全存储不可用')),
    };
    const runtime = runtimeFixture();
    const manager = new DesktopCloudConnectionManager(
      sessions as never,
      runtime as never,
      vi.fn(async () => remoteSession()),
    );

    await expect(manager.restore(profile('account-1'))).resolves.toBe('OFFLINE');
    expect(cloudLogs.warn).toHaveBeenCalledWith('Cloud connection restore unsuccessful', {
      stage: 'session_persist',
      errorType: 'Error',
    });
    expect(runtime.enableCloudSync).not.toHaveBeenCalled();
  });

  it('interrupts pending sync startup before waiting for the cloud check to stop', async () => {
    let finishConnect!: () => void;
    const runtime = runtimeFixture();
    runtime.enableCloudSync.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finishConnect = resolve;
        }),
    );
    runtime.disableCloudSync.mockImplementation(async () => {
      finishConnect?.();
    });
    const manager = new DesktopCloudConnectionManager(
      { load: vi.fn().mockResolvedValue(stored), refresh: vi.fn() } as never,
      runtime as never,
      vi.fn().mockImplementation(async () => remoteSession()),
    );
    const checking = manager.restore(profile('account-1'));
    await vi.waitFor(() => expect(runtime.enableCloudSync).toHaveBeenCalledOnce());
    const cancelling = manager.cancel();
    try {
      await vi.waitFor(() => expect(runtime.disableCloudSync).toHaveBeenCalled(), { timeout: 300 });
    } finally {
      finishConnect();
      await Promise.all([checking, cancelling]);
    }
  });

  it('retires old validation before a new authenticated session can replace it', async () => {
    const sessions = { load: vi.fn().mockResolvedValue(stored), refresh: vi.fn() };
    const runtime = runtimeFixture();
    const response = deferredResponse();
    const manager = new DesktopCloudConnectionManager(
      sessions as never,
      runtime as never,
      vi.fn().mockReturnValue(response.promise),
    );
    const checking = manager.restore(profile('account-1'));
    await vi.waitFor(() => expect(sessions.load).toHaveBeenCalled());
    await manager.runAuthentication('profile-1', async () => {
      sessions.load.mockResolvedValue({ ...stored, token: 'token-2' });
    });
    response.resolve(remoteSession());
    await checking;
    expect(sessions.refresh).not.toHaveBeenCalled();
    expect((await sessions.load('profile-1')).token).toBe('token-2');
  });
  it('blocks concurrent refreshes until sign-out has removed the saved session', async () => {
    let finishRemove!: () => void;
    const sessions = {
      load: vi.fn().mockResolvedValue(stored),
      refresh: vi.fn(),
      remove: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            finishRemove = resolve;
          }),
      ),
    };
    const runtime = runtimeFixture();
    const response = deferredResponse();
    const fetchImpl = vi.fn().mockReturnValue(response.promise);
    const manager = new DesktopCloudConnectionManager(
      sessions as never,
      runtime as never,
      fetchImpl,
    );
    const pendingCheck = manager.restore(profile('account-1'));
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledOnce());
    const signOut = manager.clearSession('profile-1');
    await vi.waitFor(() => expect(sessions.remove).toHaveBeenCalledOnce());
    await expect(manager.restore(profile('account-1'))).resolves.toBe('REAUTH_REQUIRED');
    response.resolve(remoteSession());
    await pendingCheck;
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(sessions.refresh).not.toHaveBeenCalled();
    sessions.load.mockResolvedValue(null);
    finishRemove();
    await expect(signOut).resolves.toEqual(stored);
    expect(runtime.enableCloudSync).not.toHaveBeenCalled();
    expect(runtime.disableCloudSync).toHaveBeenCalledOnce();
  });
  it('reads local access state without waiting for or starting a cloud request', async () => {
    const fetchImpl = vi.fn(() => new Promise<Response>(() => undefined));
    const manager = new DesktopCloudConnectionManager(
      { load: vi.fn().mockResolvedValue(stored) } as never,
      { getActiveProfileId: () => 'profile-1' } as never,
      fetchImpl,
    );
    let state: string | null = null;
    void manager.getState(profile('account-1')).then((value) => {
      state = value;
    });
    await vi.waitFor(() => expect(state).toBe('CHECKING'), { timeout: 200 });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('keeps unbound guest Profiles local-only without touching the network', async () => {
    const fetchImpl = vi.fn();
    const manager = new DesktopCloudConnectionManager(
      { load: vi.fn(), refresh: vi.fn() } as never,
      { enableCloudSync: vi.fn() } as never,
      fetchImpl,
    );
    await expect(manager.getState(profile(null))).resolves.toBe('UNBOUND');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('distinguishes offline, reauthentication and account mismatch', async () => {
    const sessions = { load: vi.fn().mockResolvedValue(stored), refresh: vi.fn() };
    const runtime = runtimeFixture();
    const offline = new DesktopCloudConnectionManager(
      sessions as never,
      runtime as never,
      vi.fn().mockRejectedValue(new Error('offline')),
    );
    await expect(offline.restore(profile('account-1'))).resolves.toBe('OFFLINE');

    const unauthorized = new DesktopCloudConnectionManager(
      sessions as never,
      runtime as never,
      vi.fn().mockResolvedValue(new Response(null, { status: 401 })),
    );
    await expect(unauthorized.restore(profile('account-1'))).resolves.toBe('REAUTH_REQUIRED');

    const mismatch = new DesktopCloudConnectionManager(
      sessions as never,
      runtime as never,
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            session: { id: 'session-2', expiresAt: '2030-01-01T00:00:00.000Z' },
            user: { id: 'other-account', email: 'other@example.com', name: 'Other' },
          }),
          { status: 200 },
        ),
      ),
    );
    await expect(mismatch.restore(profile('account-1'))).resolves.toBe('REAUTH_REQUIRED');
  });

  it('refreshes the real session metadata and enables sync only when online', async () => {
    const sessions = {
      load: vi.fn().mockResolvedValue(stored),
      refresh: vi.fn(),
      getValidToken: vi.fn(),
    };
    const runtime = runtimeFixture();
    const manager = new DesktopCloudConnectionManager(
      sessions as never,
      runtime as never,
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            session: { id: 'session-2', expiresAt: '2031-01-01T00:00:00.000Z' },
            user: { id: 'account-1', email: 'user@example.com', name: 'User', emailVerified: true },
          }),
          { status: 200 },
        ),
      ),
    );

    await expect(manager.restore(profile('account-1'))).resolves.toBe('ONLINE');
    expect(sessions.refresh).toHaveBeenCalledWith(
      'profile-1',
      expect.objectContaining({
        sessionId: 'session-2',
        expiresAt: '2031-01-01T00:00:00.000Z',
      }),
    );
    expect(runtime.enableCloudSync).toHaveBeenCalledOnce();
  });

  it('shares an in-flight check and keeps existing sync credentials usable after a refresh', async () => {
    const sessions = {
      load: vi.fn().mockResolvedValue(stored),
      refresh: vi.fn(),
      getValidToken: vi.fn().mockResolvedValue('token-1'),
    };
    const runtime = runtimeFixture();
    const response = deferredResponse();
    const fetchImpl = vi
      .fn()
      .mockReturnValueOnce(response.promise)
      .mockImplementation(async () => remoteSession());
    const manager = new DesktopCloudConnectionManager(
      sessions as never,
      runtime as never,
      fetchImpl,
    );
    const first = manager.restore(profile('account-1'));
    const second = manager.restore(profile('account-1'));
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));
    response.resolve(remoteSession());
    expect(await Promise.all([first, second])).toEqual(['ONLINE', 'ONLINE']);
    const credentials = runtime.enableCloudSync.mock.calls[0]![0];
    await manager.restore(profile('account-1'));
    await expect(credentials.getAccessToken()).resolves.toBe('token-1');
    await expect(manager.getState(profile('account-1'))).resolves.toBe('ONLINE');
  });

  it('cancels a non-cooperative request and ignores its late response after a profile switch', async () => {
    const sessions = { load: vi.fn().mockResolvedValue(stored), refresh: vi.fn() };
    const runtime = runtimeFixture();
    const response = deferredResponse();
    const fetchImpl = vi.fn().mockReturnValue(response.promise);
    const manager = new DesktopCloudConnectionManager(
      sessions as never,
      runtime as never,
      fetchImpl,
    );
    const pending = manager.restore(profile('account-1'));
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledOnce());
    runtime.getActiveProfileDescriptorSync.mockReturnValue(null);
    await manager.cancel();
    expect(await pending).toBe('OFFLINE');
    expect(fetchImpl.mock.calls[0]![1].signal.aborted).toBe(true);
    response.resolve(remoteSession());
    await response.promise;
    await Promise.resolve();
    expect(sessions.refresh).not.toHaveBeenCalled();
    expect(runtime.enableCloudSync).not.toHaveBeenCalled();
  });

  it('notifies the restored-session hook only after the connection is ONLINE', async () => {
    const sessions = { load: vi.fn().mockResolvedValue(stored), refresh: vi.fn() };
    const runtime = runtimeFixture();
    const onSessionRestored = vi.fn();
    const manager = new DesktopCloudConnectionManager(
      sessions as never,
      runtime as never,
      vi.fn().mockResolvedValue(remoteSession()),
      { onSessionRestored },
    );

    await expect(manager.restore(profile('account-1'))).resolves.toBe('ONLINE');
    expect(onSessionRestored).toHaveBeenCalledWith('profile-1');

    const offlineSessions = { load: vi.fn().mockResolvedValue(stored), refresh: vi.fn() };
    const offline = new DesktopCloudConnectionManager(
      offlineSessions as never,
      runtimeFixture() as never,
      vi.fn().mockRejectedValue(new Error('offline')),
      { onSessionRestored },
    );
    onSessionRestored.mockClear();
    await expect(offline.restore(profile('account-1'))).resolves.toBe('OFFLINE');
    expect(onSessionRestored).not.toHaveBeenCalled();
  });

  it('coalesces rejected uploads and cancels renewal after switching profiles', async () => {
    vi.useFakeTimers();
    const runtime = runtimeFixture();
    const sessions = { load: vi.fn().mockResolvedValue(stored), refresh: vi.fn() };
    const fetchImpl = vi.fn(async () => remoteSession());
    const manager = new DesktopCloudConnectionManager(
      sessions as never,
      runtime as never,
      fetchImpl,
    );
    await manager.restore(profile('account-1'));
    const provider = runtime.enableCloudSync.mock.calls[0]![0];
    provider.onUnauthorized();
    await vi.advanceTimersByTimeAsync(10_000);
    provider.onUnauthorized();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(runtime.enableCloudSync).toHaveBeenCalledOnce();
    runtime.getActiveProfileDescriptorSync.mockReturnValue(profile('account-2'));
    await vi.advanceTimersByTimeAsync(6 * 60 * 60_000);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('recovers stale local expiry after an offline start and stops on server rejection', async () => {
    vi.useFakeTimers();
    const sessions = {
      load: vi.fn().mockResolvedValue({ ...stored, expiresAt: new Date(0).toISOString() }),
      refresh: vi.fn(),
    };
    const runtime = runtimeFixture();
    const fetchImpl = vi
      .fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(remoteSession())
      .mockResolvedValueOnce(new Response(null, { status: 401 }));
    const manager = new DesktopCloudConnectionManager(
      sessions as never,
      runtime as never,
      fetchImpl,
    );
    expect(await manager.restore(profile('account-1'))).toBe('OFFLINE');
    expect(runtime.enableCloudSync).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(sessions.refresh).toHaveBeenCalledOnce();
    expect(runtime.enableCloudSync).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(6 * 60 * 60_000);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(runtime.disableCloudSync).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('times out a response body and cancels the pending retry on teardown', async () => {
    vi.useFakeTimers();
    const response = new Response(new ReadableStream());
    const sessions = { load: vi.fn().mockResolvedValue(stored), refresh: vi.fn() };
    const runtime = runtimeFixture();
    const fetchImpl = vi.fn().mockResolvedValue(response);
    const manager = new DesktopCloudConnectionManager(
      sessions as never,
      runtime as never,
      fetchImpl,
    );
    const pending = manager.restore(profile('account-1'));
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledOnce());
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await pending).toBe('OFFLINE');
    expect(vi.getTimerCount()).toBe(1);
    await manager.cancel();
    expect(vi.getTimerCount()).toBe(0);
    expect(runtime.enableCloudSync).not.toHaveBeenCalled();
  });
});

describe('Cloud closure restoration contract', () => {
  it.each([
    [
      403,
      '{"code":"ACCOUNT_CLOSED","error":"Account closure in progress or completed"}',
      'ACCOUNT_CLOSED',
    ],
    [403, '{"code":"FORBIDDEN"}', 'OFFLINE'],
    [403, '{', 'OFFLINE'],
    [503, '{"code":"ACCOUNT_CLOSED"}', 'OFFLINE'],
  ])(
    'classifies HTTP %s and %s without leaving the opened local profile',
    async (status, body, expected) => {
      const sessions = {
        load: vi.fn().mockResolvedValue(stored),
        refresh: vi.fn(),
        remove: vi.fn(),
      };
      const runtime = runtimeFixture();
      const descriptor = profile('account-1');
      const manager = new DesktopCloudConnectionManager(
        sessions as never,
        runtime as never,
        vi.fn(
          async () =>
            new Response(body, { status, headers: { 'Content-Type': 'application/json' } }),
        ),
      );
      const state = await manager.restore(descriptor);
      expect(runtime.getActiveProfileDescriptorSync()?.profileId).toBe(descriptor.profileId);
      expect(runtime.enableCloudSync).not.toHaveBeenCalled();
      expect(sessions.refresh).not.toHaveBeenCalled();
      expect(sessions.remove).not.toHaveBeenCalled();
      expect(state).toBe(expected);
    },
  );
});
