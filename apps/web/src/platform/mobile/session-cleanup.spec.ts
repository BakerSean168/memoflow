import { describe, expect, it, vi } from 'vitest';
import {
  createSessionCleanupCoordinator,
  type SessionCleanupContext,
  type SessionCleanupIdentity,
} from './session-cleanup';

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('createSessionCleanupCoordinator', () => {
  it('captures the previous identity before resetting auth state and releases resources in order', async () => {
    const events: string[] = [];
    let authIdentity: SessionCleanupIdentity | null = {
      serverOrigin: 'https://memoflow.example',
      identityId: 'identity-42',
      profile: 'profile-a',
    };
    const seenPairingIdentities: SessionCleanupIdentity[] = [];
    const seenCredentialIdentities: SessionCleanupIdentity[] = [];

    const coordinator = createSessionCleanupCoordinator({
      captureIdentity: () => {
        events.push('capture-identity');
        return authIdentity;
      },
      disposeOfflineRuntime: () => {
        events.push('dispose-offline-runtime');
      },
      disposeRealtime: () => {
        events.push('dispose-realtime');
      },
      clearPairing: (ctx) => {
        events.push('clear-pairing');
        seenPairingIdentities.push(ctx.previousIdentity);
      },
      clearCredentials: (ctx) => {
        events.push('clear-credentials');
        seenCredentialIdentities.push(ctx.previousIdentity);
      },
      resetAuthState: () => {
        events.push('reset-auth-state');
        authIdentity = null;
      },
      navigate: () => {
        events.push('navigate');
      },
    });

    const result = await coordinator.cleanup('logout');

    expect(events).toEqual([
      'capture-identity',
      'dispose-offline-runtime',
      'dispose-realtime',
      'clear-pairing',
      'clear-credentials',
      'reset-auth-state',
      'navigate',
    ]);
    expect(result).toEqual({
      reason: 'logout',
      previousIdentity: {
        serverOrigin: 'https://memoflow.example',
        identityId: 'identity-42',
        profile: 'profile-a',
      },
      deduplicated: false,
      failures: [],
      navigated: true,
    });
    expect(seenPairingIdentities).toEqual([result.previousIdentity]);
    expect(seenCredentialIdentities).toEqual([result.previousIdentity]);
    expect(authIdentity).toBeNull();
    expect(coordinator.isCleaningUp()).toBe(false);
  });

  it('coalesces concurrent 401 cleanups and navigates only once', async () => {
    const clearGate = deferred();
    const captureIdentity = vi.fn(() => ({
      serverOrigin: 'https://memoflow.example',
      identityId: 'identity-1',
      profile: 'default',
    }));
    const disposeOfflineRuntime = vi.fn();
    const disposeRealtime = vi.fn();
    const clearPairing = vi.fn();
    const clearCredentials = vi.fn(() => clearGate.promise);
    const resetAuthState = vi.fn();
    const navigate = vi.fn();

    const coordinator = createSessionCleanupCoordinator({
      captureIdentity,
      disposeOfflineRuntime,
      disposeRealtime,
      clearPairing,
      clearCredentials,
      resetAuthState,
      navigate,
    });

    const first = coordinator.cleanup('unauthorized');
    const second = coordinator.cleanup('unauthorized');
    const third = coordinator.cleanup('unauthorized');

    expect(coordinator.isCleaningUp()).toBe(true);
    clearGate.resolve();

    const results = await Promise.all([first, second, third]);

    expect(captureIdentity).toHaveBeenCalledTimes(1);
    expect(disposeOfflineRuntime).toHaveBeenCalledTimes(1);
    expect(disposeRealtime).toHaveBeenCalledTimes(1);
    expect(clearPairing).toHaveBeenCalledTimes(1);
    expect(clearCredentials).toHaveBeenCalledTimes(1);
    expect(resetAuthState).toHaveBeenCalledTimes(1);
    expect(navigate).toHaveBeenCalledTimes(1);

    expect(results[0].deduplicated).toBe(false);
    expect(results[1].deduplicated).toBe(true);
    expect(results[2].deduplicated).toBe(true);
    expect(results[1].previousIdentity).toEqual(results[0].previousIdentity);
    expect(results[2].navigated).toBe(true);
    expect(coordinator.isCleaningUp()).toBe(false);
  });

  it('coalesces duplicate logout calls and allows a fresh cleanup after settling', async () => {
    const navigate = vi.fn();
    const clearCredentials = vi.fn();
    let activeIdentity: SessionCleanupIdentity = { identityId: 'first-user' };

    const coordinator = createSessionCleanupCoordinator({
      captureIdentity: () => activeIdentity,
      clearCredentials,
      navigate,
    });

    const [a, b] = await Promise.all([
      coordinator.cleanup('logout'),
      coordinator.cleanup('logout'),
    ]);

    expect(a.deduplicated).toBe(false);
    expect(b.deduplicated).toBe(true);
    expect(clearCredentials).toHaveBeenCalledTimes(1);
    expect(navigate).toHaveBeenCalledTimes(1);

    // Next independent session can be cleaned up again with its own identity.
    activeIdentity = { identityId: 'second-user' };
    const next = await coordinator.cleanup('session-expired');
    expect(next.deduplicated).toBe(false);
    expect(next.previousIdentity).toEqual({ identityId: 'second-user' });
    expect(clearCredentials).toHaveBeenCalledTimes(2);
    expect(navigate).toHaveBeenCalledTimes(2);
  });

  it('waits for delayed secure storage clearing before resetting auth state and navigating', async () => {
    const storageStarted = deferred();
    const storageGate = deferred();
    const events: string[] = [];

    const coordinator = createSessionCleanupCoordinator({
      captureIdentity: () => {
        events.push('capture');
        return { identityId: 'delayed-user', serverOrigin: 'https://memoflow.example' };
      },
      clearCredentials: async () => {
        events.push('clear-credentials:start');
        storageStarted.resolve();
        await storageGate.promise;
        events.push('clear-credentials:done');
      },
      resetAuthState: () => {
        events.push('reset-auth-state');
      },
      navigate: () => {
        events.push('navigate');
      },
    });

    const cleanupPromise = coordinator.cleanup('logout');
    await storageStarted.promise;

    expect(events).toEqual(['capture', 'clear-credentials:start']);
    expect(coordinator.isCleaningUp()).toBe(true);

    // A competing 401 arriving while secure storage is still pending joins the run.
    const joinedPromise = coordinator.cleanup('unauthorized');

    storageGate.resolve();
    const [primary, joined] = await Promise.all([cleanupPromise, joinedPromise]);

    expect(events).toEqual([
      'capture',
      'clear-credentials:start',
      'clear-credentials:done',
      'reset-auth-state',
      'navigate',
    ]);
    expect(primary.deduplicated).toBe(false);
    expect(joined.deduplicated).toBe(true);
    expect(joined.reason).toBe('logout');
  });

  it('isolates partial dispose failures and still completes remaining steps and navigation', async () => {
    const offlineError = new Error('offline close failed');
    const pairingError = new Error('pairing store unavailable');
    const reported: Array<{ step: string; error: unknown }> = [];
    const executed: string[] = [];

    const coordinator = createSessionCleanupCoordinator({
      captureIdentity: () => ({
        identityId: 'user-7',
        serverOrigin: 'https://memoflow.example',
      }),
      disposeOfflineRuntime: () => {
        executed.push('dispose-offline-runtime');
        throw offlineError;
      },
      disposeRealtime: () => {
        executed.push('dispose-realtime');
      },
      clearPairing: async () => {
        executed.push('clear-pairing');
        throw pairingError;
      },
      clearCredentials: () => {
        executed.push('clear-credentials');
      },
      resetAuthState: () => {
        executed.push('reset-auth-state');
      },
      navigate: () => {
        executed.push('navigate');
      },
      onError: (failure) => {
        reported.push({ step: failure.step, error: failure.error });
        throw new Error('observer failure should also be isolated');
      },
    });

    const result = await coordinator.cleanup('unauthorized');

    expect(executed).toEqual([
      'dispose-offline-runtime',
      'dispose-realtime',
      'clear-pairing',
      'clear-credentials',
      'reset-auth-state',
      'navigate',
    ]);
    expect(result.navigated).toBe(true);
    expect(result.failures).toEqual([
      { step: 'dispose-offline-runtime', error: offlineError },
      { step: 'clear-pairing', error: pairingError },
    ]);
    expect(reported).toEqual([
      { step: 'dispose-offline-runtime', error: offlineError },
      { step: 'clear-pairing', error: pairingError },
    ]);
  });

  it('isolates captureIdentity and navigate failures gracefully', async () => {
    const captureError = new Error('identity unavailable');
    const navigateError = new Error('router unavailable');
    const clearedWith: SessionCleanupContext[] = [];

    const coordinator = createSessionCleanupCoordinator({
      captureIdentity: () => {
        throw captureError;
      },
      clearCredentials: (ctx) => {
        clearedWith.push(ctx);
      },
      navigate: () => {
        throw navigateError;
      },
    });

    const result = await coordinator.cleanup('session-expired');

    expect(clearedWith).toEqual([{ reason: 'session-expired', previousIdentity: {} }]);
    expect(result.previousIdentity).toEqual({});
    expect(result.navigated).toBe(false);
    expect(result.failures).toEqual([
      { step: 'capture-identity', error: captureError },
      { step: 'navigate', error: navigateError },
    ]);
  });

  it('preserves unsynced local business data when disposing the offline runtime', async () => {
    const unsyncedOutbox = [
      { id: 'task-1', title: 'Offline draft task', synced: false },
      { id: 'task-2', title: 'Pending update', synced: false },
    ];
    let runtimeDisposed = false;
    let authToken: string | null = 'secret-token';

    const coordinator = createSessionCleanupCoordinator({
      captureIdentity: () => ({
        serverOrigin: 'https://memoflow.example',
        identityId: 'identity-offline',
        profile: 'profile-offline',
      }),
      disposeOfflineRuntime: () => {
        runtimeDisposed = true;
        // Intentionally only releases the runtime handle; outbox stays intact.
      },
      clearCredentials: () => {
        authToken = null;
      },
    });

    const result = await coordinator.cleanup('unauthorized');

    expect(runtimeDisposed).toBe(true);
    expect(authToken).toBeNull();
    expect(result.failures).toEqual([]);
    expect(unsyncedOutbox).toEqual([
      { id: 'task-1', title: 'Offline draft task', synced: false },
      { id: 'task-2', title: 'Pending update', synced: false },
    ]);
  });
});
