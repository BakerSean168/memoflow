import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestPinia } from '@memoflow/test-utils';
import { RendererEventChannels } from '@memoflow/desktop-contracts';
import type { ServerStateInvalidation } from '@memoflow/app-vue';
import { initElectronFeatures } from './electron';

const { handlers, bridge, invalidate, runtime, account, getMyProfile } = vi.hoisted(() => {
  const account = {
    getCurrentAccountId: 'profile-1',
    currentAccount: { id: 'profile-1' },
    setCurrentAccount: vi.fn(),
    setInitialized: vi.fn(),
  };
  const getMyProfile = vi.fn();
  const handlers = new Map<string, Array<(...args: unknown[]) => void>>();
  const bridge = {
    on: vi.fn((channel: string, cb: (...args: unknown[]) => void) => {
      handlers.set(channel, [...(handlers.get(channel) ?? []), cb]);
    }),
    off: vi.fn(),
    invoke: vi.fn(async () => undefined),
  };

  const invalidate = vi.fn(async (_intent: unknown) => undefined);
  const runtime = {
    queryClient: {},
    dispatcher: { invalidate },
    dispose: vi.fn(),
    clearIdentity: vi.fn(),
  };

  return { handlers, bridge, invalidate, runtime, account, getMyProfile };
});

vi.mock('./electron-bridge', () => ({
  getElectronBridge: () => bridge,
}));

vi.mock('./server-state', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./server-state')>();
  return {
    ...actual,
    getDesktopServerStateRuntime: () => runtime,
  };
});

vi.mock('@memoflow/account-client', () => ({ createAccountIpcClient: () => ({ getMyProfile }) }));
vi.mock('@memoflow/account-ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@memoflow/account-ui')>()),
  useAccountStore: () => account,
}));

vi.mock('@memoflow/goal-ui', () => ({
  useGoalStore: () => ({ setInitialized: vi.fn() }),
}));

function emitDbChanged(tables: string[]): void {
  for (const cb of handlers.get(RendererEventChannels.DB_CHANGED) ?? []) {
    cb({ tables });
  }
}

function dispatchedIntents(): ServerStateInvalidation[] {
  return invalidate.mock.calls.map((call) => call[0] as ServerStateInvalidation);
}

describe('initElectronFeatures DB_CHANGED pilot routing (Step 3)', () => {
  beforeEach(() => {
    handlers.clear();
    vi.clearAllMocks();
    account.currentAccount = { id: 'profile-1' };
    getMyProfile.mockResolvedValue({
      ok: true,
      data: { account: { id: 'profile-1', profile: { nickname: 'Pulled' } } },
    });
    createTestPinia();
    // Desktop renderer tests run under the node environment; electron.ts touches window/DOM.
    vi.stubGlobal('window', { addEventListener: vi.fn(), dispatchEvent: vi.fn() });
    vi.stubGlobal(
      'CustomEvent',
      class CustomEvent {
        detail: unknown;
        constructor(_type: string, init?: { detail?: unknown }) {
          this.detail = init?.detail;
        }
      },
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('routes pilot tables to the dispatcher and keeps non-pilot modules on the legacy path', () => {
    initElectronFeatures({} as never);

    emitDbChanged(['notifications', 'task_plans', 'goals']);

    expect(dispatchedIntents()).toHaveLength(3);
    expect(dispatchedIntents()[0]).toEqual({
      target: 'notification',
      identityScope: 'profile-1',
      source: 'powersync',
    });
    expect(dispatchedIntents()[1]).toEqual({
      target: 'goal-home',
      identityScope: 'profile-1',
      source: 'powersync',
    });
    expect(dispatchedIntents()[2]).toEqual({
      target: 'task-plan',
      identityScope: 'profile-1',
      source: 'powersync',
      projection: 'all',
    });
  }, 60_000);

  it('refreshes account changes without pilot intents and drops stale replies', async () => {
    initElectronFeatures({} as never);

    emitDbChanged(['accounts']);

    expect(dispatchedIntents()).toHaveLength(0);
    await vi.waitFor(() =>
      expect(account.setCurrentAccount).toHaveBeenCalledWith({
        id: 'profile-1',
        profile: { nickname: 'Pulled' },
      }),
    );
    emitDbChanged(['accounts']);
    account.currentAccount = { id: 'profile-2' };
    await Promise.resolve();
    expect(account.setCurrentAccount).toHaveBeenCalledOnce();
  }, 60_000);

  it('routes Task and Calendar facts to identity-scoped reads without a Pinia flag', () => {
    initElectronFeatures({} as never);
    emitDbChanged(['schedules', 'task_occurrences', 'schedules']);
    expect(dispatchedIntents()).toEqual([
      { target: 'task-occurrence', identityScope: 'profile-1', source: 'powersync' },
      { target: 'schedule-calendar', identityScope: 'profile-1', source: 'powersync' },
    ]);
  });

  it('ignores DB_CHANGED payloads without tables', () => {
    initElectronFeatures({} as never);

    for (const cb of handlers.get(RendererEventChannels.DB_CHANGED) ?? []) {
      cb(undefined);
    }

    expect(dispatchedIntents()).toHaveLength(0);
  }, 60_000);
});
