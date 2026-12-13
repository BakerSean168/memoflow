import { describe, expect, it, vi } from 'vitest';
import type {
  DesktopUpdateFailureDTO,
  DesktopUpdateReleaseDTO,
  DesktopUpdateSnapshotDTO,
} from '@memoflow/desktop-contracts';
import { DesktopShutdownCoordinator } from '../../../lifecycle/desktop-shutdown-coordinator';
import type {
  DesktopUpdateInstallReceipt,
  DesktopUpdateInstallReceiptStore,
} from './desktop-update-install-receipt';
import {
  failDesktopUpdate,
  recoverDesktopUpdateFailure,
  requestDesktopUpdateRestart,
} from '../domain/desktop-update-state';
import {
  type DesktopUpdateInstallUpdatePort,
  UpdateInstallCoordinator,
} from './update-install-coordinator';

const release: DesktopUpdateReleaseDTO = {
  version: '1.2.3',
  channel: 'stable',
  publishedAt: '2026-09-30T00:00:00.000Z',
  releaseNotes: 'Release',
  releaseNotesUrl: null,
};

const capabilities = {
  canCheck: true,
  canBackgroundCheck: true,
  canDownload: true,
  canSelfInstall: true,
  canAutoDownload: true,
  installAuthority: 'memoflow' as const,
};

class FakeUpdatePort implements DesktopUpdateInstallUpdatePort {
  snapshot: DesktopUpdateSnapshotDTO = {
    state: {
      type: 'ready',
      intent: 'explicit',
      release,
    },
    currentVersion: '1.2.2',
    channel: 'stable',
    owner: 'memoflow-direct',
    capabilities,
  };

  // Drive the canonical state machine so retry tests exercise the real
  // failed -> ready recovery instead of a hand-reset snapshot.
  readonly beginRestartAndInstall = vi.fn(() => {
    let state = this.snapshot.state;
    if (state.type === 'failed' && state.recoverableTo === 'ready') {
      state = recoverDesktopUpdateFailure(state, {
        currentVersion: this.snapshot.currentVersion,
        recoveredAt: '2026-09-30T08:30:00.000Z',
        intent: 'explicit',
      });
    }
    this.snapshot = { ...this.snapshot, state: requestDesktopUpdateRestart(state) };
    return this.snapshot;
  });

  readonly handoffInstall = vi.fn();

  readonly failInstall = vi.fn((failure: DesktopUpdateFailureDTO) => {
    if (this.snapshot.state.type !== 'restarting') return this.snapshot;
    this.snapshot = {
      ...this.snapshot,
      state: failDesktopUpdate(this.snapshot.state, 'install', failure),
    };
    return this.snapshot;
  });

  getSnapshot(): DesktopUpdateSnapshotDTO {
    return this.snapshot;
  }
}

class MemoryReceiptStore implements DesktopUpdateInstallReceiptStore {
  readonly writes: DesktopUpdateInstallReceipt[] = [];
  failWrites = false;

  async read(): Promise<DesktopUpdateInstallReceipt | null> {
    return this.writes.at(-1) ?? null;
  }

  async write(receipt: DesktopUpdateInstallReceipt): Promise<void> {
    if (this.failWrites) throw new Error('/private/install-receipt.json unavailable');
    this.writes.push({ ...receipt });
  }

  async clear(): Promise<void> {
    this.writes.splice(0);
  }
}

function completedShutdown(cleanup = vi.fn(async () => undefined)) {
  return {
    shutdown: new DesktopShutdownCoordinator({ cleanup }),
    cleanup,
  };
}

describe('UpdateInstallCoordinator', () => {
  it('does nothing unless the canonical update state is ready', async () => {
    const update = new FakeUpdatePort();
    update.snapshot = {
      ...update.snapshot,
      state: {
        type: 'idle',
        currentVersion: '1.2.2',
        lastCheckedAt: null,
        lastOutcome: null,
      },
    };
    const receiptStore = new MemoryReceiptStore();
    const { shutdown, cleanup } = completedShutdown();
    const forceExit = vi.fn();

    const coordinator = new UpdateInstallCoordinator({
      update,
      shutdown,
      receiptStore,
      forceExit,
    });

    await expect(coordinator.requestRestartAndInstall()).resolves.toEqual(update.snapshot);

    expect(update.beginRestartAndInstall).not.toHaveBeenCalled();
    expect(cleanup).not.toHaveBeenCalled();
    expect(receiptStore.writes).toEqual([]);
    expect(forceExit).not.toHaveBeenCalled();
  });

  it('deduplicates duplicate restart requests into one install flight', async () => {
    let resolveCleanup: (() => void) | null = null;
    const cleanup = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveCleanup = resolve;
        }),
    );
    const update = new FakeUpdatePort();
    const receiptStore = new MemoryReceiptStore();
    const shutdown = new DesktopShutdownCoordinator({ cleanup });
    const forceExit = vi.fn();

    const coordinator = new UpdateInstallCoordinator({
      update,
      shutdown,
      receiptStore,
      forceExit,
      handoffWatchdogMs: 60_000,
    });

    const first = coordinator.requestRestartAndInstall();
    const second = coordinator.requestRestartAndInstall();

    expect(first).toBe(second);
    expect(update.beginRestartAndInstall).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(cleanup).toHaveBeenCalledTimes(1));

    resolveCleanup?.();
    await first;

    expect(update.handoffInstall).toHaveBeenCalledTimes(1);
  });

  it('writes restart, shutdown, and handoff receipt stages around destructive cleanup', async () => {
    const update = new FakeUpdatePort();
    const receiptStore = new MemoryReceiptStore();
    const { shutdown } = completedShutdown();

    const coordinator = new UpdateInstallCoordinator({
      update,
      shutdown,
      receiptStore,
      forceExit: vi.fn(),
      now: () => new Date('2026-09-30T08:30:00.000Z'),
      handoffWatchdogMs: 60_000,
    });

    const snapshot = await coordinator.requestRestartAndInstall();

    expect(snapshot.state.type).toBe('restarting');
    await vi.waitFor(() => expect(receiptStore.writes).toHaveLength(3));
    expect(receiptStore.writes).toEqual([
      {
        previousVersion: '1.2.2',
        expectedVersion: '1.2.3',
        requestedAt: '2026-09-30T08:30:00.000Z',
        stage: 'restart-requested',
      },
      {
        previousVersion: '1.2.2',
        expectedVersion: '1.2.3',
        requestedAt: '2026-09-30T08:30:00.000Z',
        stage: 'shutdown-complete',
      },
      {
        previousVersion: '1.2.2',
        expectedVersion: '1.2.3',
        requestedAt: '2026-09-30T08:30:00.000Z',
        stage: 'installer-handoff',
      },
    ]);
    expect(shutdown.shouldAllowProcessExit).toBe(true);
    expect(update.handoffInstall).toHaveBeenCalledTimes(1);
  });

  it('keeps the app in a retryable failed state if the initial receipt cannot be persisted', async () => {
    const update = new FakeUpdatePort();
    const receiptStore = new MemoryReceiptStore();
    receiptStore.failWrites = true;
    const { shutdown, cleanup } = completedShutdown();
    const forceExit = vi.fn();

    const coordinator = new UpdateInstallCoordinator({
      update,
      shutdown,
      receiptStore,
      forceExit,
    });

    const failed = await coordinator.requestRestartAndInstall();

    expect(failed.state).toMatchObject({
      type: 'failed',
      operation: 'install',
      recoverableTo: 'ready',
      failure: {
        code: 'install-receipt-failed',
        retryable: true,
      },
    });
    expect(cleanup).not.toHaveBeenCalled();
    expect(forceExit).not.toHaveBeenCalled();

    receiptStore.failWrites = false;
    // Second click from the real failed state: no manual reset to ready.
    const retried = await coordinator.requestRestartAndInstall();
    expect(update.beginRestartAndInstall).toHaveBeenCalledTimes(2);
    expect(retried.state.type).toBe('restarting');
    expect(update.handoffInstall).toHaveBeenCalledOnce();
    expect(receiptStore.writes.length).toBeGreaterThan(0);
  });

  it('never hands off an update when durable shutdown cleanup fails, and keeps the process runnable', async () => {
    const update = new FakeUpdatePort();
    const receiptStore = new MemoryReceiptStore();
    const cleanup = vi.fn(async () => {
      throw new Error('routine occurrence flush failed');
    });
    const shutdown = new DesktopShutdownCoordinator({ cleanup });
    const forceExit = vi.fn();

    const coordinator = new UpdateInstallCoordinator({
      update,
      shutdown,
      receiptStore,
      forceExit,
    });

    const failed = await coordinator.requestRestartAndInstall();

    expect(failed.state).toMatchObject({
      type: 'failed',
      operation: 'install',
      failure: { code: 'shutdown-failed' },
    });
    expect(update.handoffInstall).not.toHaveBeenCalled();
    expect(shutdown.shouldAllowProcessExit).toBe(false);
    expect(forceExit).not.toHaveBeenCalled();
  });

  it('can retry the install after a durability veto once the Profile is healthy again', async () => {
    const update = new FakeUpdatePort();
    const receiptStore = new MemoryReceiptStore();
    let flushFails = true;
    const cleanup = vi.fn(async () => {
      if (flushFails) throw new Error('routine occurrence flush failed');
    });
    const shutdown = new DesktopShutdownCoordinator({ cleanup });
    const forceExit = vi.fn();
    const coordinator = new UpdateInstallCoordinator({
      update,
      shutdown,
      receiptStore,
      forceExit,
    });

    await expect(coordinator.requestRestartAndInstall()).resolves.toMatchObject({
      state: { type: 'failed', failure: { code: 'shutdown-failed' } },
    });
    expect(update.handoffInstall).not.toHaveBeenCalled();

    // The user kept the app alive and retries from the real failed state.
    flushFails = false;

    await coordinator.requestRestartAndInstall();

    expect(cleanup).toHaveBeenCalledTimes(2);
    expect(update.beginRestartAndInstall).toHaveBeenCalledTimes(2);
    expect(update.handoffInstall).toHaveBeenCalledOnce();
    expect(forceExit).not.toHaveBeenCalled();
  });

  it('does not steal terminal ownership if normal quit acquired shutdown first', async () => {
    let resolveCleanup: (() => void) | null = null;
    const shutdown = new DesktopShutdownCoordinator({
      cleanup: () =>
        new Promise<void>((resolve) => {
          resolveCleanup = resolve;
        }),
    });
    const normalQuit = shutdown.request('normal-quit');

    const update = new FakeUpdatePort();
    const receiptStore = new MemoryReceiptStore();
    const forceExit = vi.fn();
    const coordinator = new UpdateInstallCoordinator({
      update,
      shutdown,
      receiptStore,
      forceExit,
    });

    const install = coordinator.requestRestartAndInstall();
    resolveCleanup?.();
    await normalQuit;
    const failed = await install;

    expect(failed.state).toMatchObject({
      type: 'failed',
      failure: { code: 'shutdown-failed' },
    });
    expect(update.handoffInstall).not.toHaveBeenCalled();
    expect(forceExit).not.toHaveBeenCalled();
    expect(shutdown.currentOwnerReason).toBe('normal-quit');
  });

  it('retries install after a concurrent normal quit vetoes and the user cancels it', async () => {
    let cleanupFails = true;
    const cleanup = vi.fn(async () => {
      if (cleanupFails) throw new Error('routine occurrence flush failed');
    });
    const shutdown = new DesktopShutdownCoordinator({ cleanup });
    const update = new FakeUpdatePort();
    const receiptStore = new MemoryReceiptStore();
    const forceExit = vi.fn();
    const coordinator = new UpdateInstallCoordinator({
      update,
      shutdown,
      receiptStore,
      forceExit,
    });

    // The normal quit owns cleanup and fails its durability check; the
    // concurrent install request observes that settlement but must not turn it
    // into a permanent install lock.
    const normalQuit = shutdown.request('normal-quit');
    const install = coordinator.requestRestartAndInstall();
    await normalQuit;
    await expect(install).resolves.toMatchObject({
      state: { type: 'failed', failure: { code: 'shutdown-failed' } },
    });
    expect(update.handoffInstall).not.toHaveBeenCalled();

    // The user cancels the quit, fixes the veto and retries the install.
    cleanupFails = false;

    const retried = await coordinator.requestRestartAndInstall();

    expect(update.beginRestartAndInstall).toHaveBeenCalledTimes(2);
    expect(cleanup).toHaveBeenCalledTimes(2);
    expect(retried.state.type).toBe('restarting');
    expect(update.handoffInstall).toHaveBeenCalledOnce();
    expect(forceExit).not.toHaveBeenCalled();
  });

  it('forces process exit if installer handoff throws after destructive cleanup', async () => {
    const update = new FakeUpdatePort();
    update.handoffInstall.mockImplementationOnce(() => {
      throw new Error('/private/cache/installer failed');
    });
    const receiptStore = new MemoryReceiptStore();
    const { shutdown } = completedShutdown();
    const forceExit = vi.fn();

    const coordinator = new UpdateInstallCoordinator({
      update,
      shutdown,
      receiptStore,
      forceExit,
    });

    const failed = await coordinator.requestRestartAndInstall();

    expect(failed.state).toMatchObject({
      type: 'failed',
      failure: {
        code: 'install-handoff-failed',
        retryable: true,
      },
    });
    expect(forceExit).toHaveBeenCalledTimes(1);
  });

  it('uses a bounded watchdog when quitAndInstall returns but the old process stays alive', async () => {
    vi.useFakeTimers();
    try {
      const update = new FakeUpdatePort();
      const receiptStore = new MemoryReceiptStore();
      const { shutdown } = completedShutdown();
      const forceExit = vi.fn();

      const coordinator = new UpdateInstallCoordinator({
        update,
        shutdown,
        receiptStore,
        forceExit,
        handoffWatchdogMs: 15_000,
      });

      await coordinator.requestRestartAndInstall();
      expect(forceExit).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(14_999);
      expect(forceExit).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      expect(forceExit).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
