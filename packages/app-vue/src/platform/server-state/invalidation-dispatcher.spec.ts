import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryObserver } from '@tanstack/vue-query';
import type { QueryKey } from '@tanstack/vue-query';
import { createTestServerQueryClient } from './query-client';
import {
  createServerStateInvalidationDispatcher,
  type ServerStateInvalidation,
} from './invalidation-dispatcher';
import {
  goalHomeQueryKeys,
  labelCatalogQueryKeys,
  notificationQueryKeys,
  plannerOwnerQueryKeys,
  routineUpcomingQueryKeys,
  taskPlanQueryKeys,
  taskOccurrenceQueryKeys,
  scheduleCalendarQueryKeys,
} from './query-keys';

/** Wait for the current microtask turn so dispatcher turn-batching flushes. */
async function flushTurn(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

function observeActive(
  queryClient: QueryClient,
  queryKey: QueryKey,
  queryFn: () => Promise<unknown>,
): { unsubscribe: () => void } {
  const observer = new QueryObserver(queryClient, { queryKey, queryFn });
  observer.subscribe(() => {});
  return { unsubscribe: () => observer.destroy() };
}

describe('invalidation-dispatcher — key mapping', () => {
  let invalidateQueries: ReturnType<typeof vi.fn>;
  let removeQueries: ReturnType<typeof vi.fn>;
  let queryClient: QueryClient;

  beforeEach(() => {
    invalidateQueries = vi.fn(async () => undefined);
    removeQueries = vi.fn();
    queryClient = {
      invalidateQueries,
      removeQueries,
      cancelQueries: vi.fn(async () => undefined),
    } as unknown as QueryClient;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function calledQueryKeys(): QueryKey[] {
    return invalidateQueries.mock.calls.map((call) => call[0].queryKey as QueryKey);
  }

  it('invalidates the changed identity Goal summary and Planner goal markers and merges a turn of progress writes', async () => {
    const dispatcher = createServerStateInvalidationDispatcher(queryClient);
    await Promise.all([
      dispatcher.invalidate({ target: 'goal-home', identityScope: 'id-1', source: 'mutation' }),
      dispatcher.invalidate({ target: 'goal-home', identityScope: 'id-1', source: 'powersync' }),
    ]);
    expect(calledQueryKeys()).toEqual([
      goalHomeQueryKeys.identity('id-1'),
      plannerOwnerQueryKeys.goals('id-1'),
    ]);
  });

  it('notification event invalidates lists + unread', async () => {
    const dispatcher = createServerStateInvalidationDispatcher(queryClient);
    await dispatcher.invalidate({
      target: 'notification',
      identityScope: 'id-1',
      source: 'event-bus',
    });
    await flushTurn();

    const keys = calledQueryKeys();
    expect(keys).toContainEqual(notificationQueryKeys.lists('id-1'));
    expect(keys).toContainEqual(notificationQueryKeys.unread('id-1'));
    expect(keys).toContainEqual(notificationQueryKeys.attention('id-1'));
    expect(keys).not.toContainEqual(notificationQueryKeys.details('id-1'));
  });

  it('notification event with entityId additionally invalidates detail(id)', async () => {
    const dispatcher = createServerStateInvalidationDispatcher(queryClient);
    await dispatcher.invalidate({
      target: 'notification',
      identityScope: 'id-1',
      source: 'sse',
      entityId: 'n-1',
    });
    await flushTurn();

    expect(calledQueryKeys()).toContainEqual(notificationQueryKeys.detail('id-1', 'n-1'));
  });

  it('notification mark-all / batch delete (mutation without entity) invalidates the identity root', async () => {
    const dispatcher = createServerStateInvalidationDispatcher(queryClient);
    await dispatcher.invalidate({
      target: 'notification',
      identityScope: 'id-1',
      source: 'mutation',
    });
    await flushTurn();

    expect(calledQueryKeys()).toContainEqual(notificationQueryKeys.identity('id-1'));
  });

  it('notification mark-read mutation invalidates lists + unread + detail(id)', async () => {
    const dispatcher = createServerStateInvalidationDispatcher(queryClient);
    await dispatcher.invalidate({
      target: 'notification',
      identityScope: 'id-1',
      source: 'mutation',
      entityId: 'n-1',
    });
    await flushTurn();

    const keys = calledQueryKeys();
    expect(keys).toContainEqual(notificationQueryKeys.lists('id-1'));
    expect(keys).toContainEqual(notificationQueryKeys.unread('id-1'));
    expect(keys).toContainEqual(notificationQueryKeys.attention('id-1'));
    expect(keys).toContainEqual(notificationQueryKeys.detail('id-1', 'n-1'));
  });

  it('task-plan mutation invalidates lists + detail(id) without details prefix', async () => {
    const dispatcher = createServerStateInvalidationDispatcher(queryClient);
    await dispatcher.invalidate({
      target: 'task-plan',
      identityScope: 'id-1',
      source: 'mutation',
      entityId: 't-1',
    });
    await flushTurn();

    const keys = calledQueryKeys();
    expect(keys).toContainEqual(taskPlanQueryKeys.lists('id-1'));
    expect(keys).toContainEqual(taskPlanQueryKeys.detail('id-1', 't-1'));
    expect(keys).not.toContainEqual(taskPlanQueryKeys.details('id-1'));
  });

  it('task_plans table change (projection all) invalidates lists + details prefix', async () => {
    const dispatcher = createServerStateInvalidationDispatcher(queryClient);
    await dispatcher.invalidate({
      target: 'task-plan',
      identityScope: 'id-1',
      source: 'powersync',
      projection: 'all',
    });
    await flushTurn();

    const keys = calledQueryKeys();
    expect(keys).toContainEqual(taskPlanQueryKeys.lists('id-1'));
    expect(keys).toContainEqual(taskPlanQueryKeys.details('id-1'));
  });

  it('task-plan mutation with projection lists invalidates lists only', async () => {
    const dispatcher = createServerStateInvalidationDispatcher(queryClient);
    await dispatcher.invalidate({
      target: 'task-plan',
      identityScope: 'id-1',
      source: 'mutation',
      projection: 'lists',
    });
    await flushTurn();

    const keys = calledQueryKeys();
    expect(keys).toContainEqual(taskPlanQueryKeys.lists('id-1'));
    expect(keys).not.toContainEqual(taskPlanQueryKeys.details('id-1'));
  });

  it('routine-upcoming mutation invalidates every cached range under the identity root', async () => {
    const dispatcher = createServerStateInvalidationDispatcher(queryClient);
    await dispatcher.invalidate({
      target: 'routine-upcoming',
      identityScope: 'id-1',
      source: 'mutation',
    });
    await flushTurn();

    expect(calledQueryKeys()).toContainEqual(routineUpcomingQueryKeys.identity('id-1'));
  });

  it('label-catalog powersync change invalidates the identity-scoped catalog only', async () => {
    const dispatcher = createServerStateInvalidationDispatcher(queryClient);
    await dispatcher.invalidate({
      target: 'label-catalog',
      identityScope: 'id-1',
      source: 'powersync',
    });
    await flushTurn();

    expect(calledQueryKeys()).toEqual([labelCatalogQueryKeys.identity('id-1')]);
  });

  it('label-catalog reconnect refreshes the mounted catalog after cloud rows land', async () => {
    const localQueryClient = createTestServerQueryClient();
    await localQueryClient.fetchQuery({
      queryKey: labelCatalogQueryKeys.identity('id-1'),
      queryFn: async () => [],
    });
    const dispatcher = createServerStateInvalidationDispatcher(localQueryClient);
    await dispatcher.invalidate({
      target: 'label-catalog',
      identityScope: 'id-1',
      source: 'reconnect',
    });
    await flushTurn();

    expect(
      localQueryClient.getQueryState(labelCatalogQueryKeys.identity('id-1'))?.isInvalidated,
    ).toBe(true);
    localQueryClient.clear();
  });
});

describe('invalidation-dispatcher — turn batching & dedupe', () => {
  let queryClient: QueryClient;

  beforeEach(() => {
    queryClient = createTestServerQueryClient();
  });

  afterEach(() => {
    queryClient.clear();
    vi.restoreAllMocks();
  });

  it('batches same-turn intents by target+identity+projection into one refetch', async () => {
    let calls = 0;
    const key = notificationQueryKeys.unread('id-1');
    const { unsubscribe } = observeActive(queryClient, key, async () => {
      calls++;
      return { count: calls };
    });
    await flushTurn();
    expect(calls).toBe(1); // initial fetch

    const dispatcher = createServerStateInvalidationDispatcher(queryClient);
    const p1 = dispatcher.invalidate({
      target: 'notification',
      identityScope: 'id-1',
      source: 'event-bus',
      dedupeKey: 'op-1',
    });
    const p2 = dispatcher.invalidate({
      target: 'notification',
      identityScope: 'id-1',
      source: 'sse',
      dedupeKey: 'op-2',
    });
    await Promise.all([p1, p2]);
    await flushTurn();

    expect(calls).toBe(2); // exactly one refetch for the merged batch
    unsubscribe();
  });

  it('suppresses repeated events carrying the same dedupeKey', async () => {
    const dispatcher = createServerStateInvalidationDispatcher(queryClient);
    const intent: ServerStateInvalidation = {
      target: 'notification',
      identityScope: 'id-1',
      source: 'event-bus',
      dedupeKey: 'dupe-1',
    };

    await dispatcher.invalidate(intent);
    await dispatcher.invalidate(intent);
    await flushTurn();

    expect(queryClient.getQueryState(notificationQueryKeys.unread('id-1'))).toBeUndefined();
  });

  it('dedupe LRU is bounded and evicts the oldest key (pilot: 256)', async () => {
    const dispatcher = createServerStateInvalidationDispatcher(queryClient, { dedupeLimit: 2 });
    const key = notificationQueryKeys.unread('id-1');
    let calls = 0;
    const { unsubscribe } = observeActive(queryClient, key, async () => {
      calls++;
      return { count: calls };
    });
    await flushTurn();
    const initial = calls;

    for (let i = 1; i <= 3; i++) {
      await dispatcher.invalidate({
        target: 'notification',
        identityScope: 'id-1',
        source: 'event-bus',
        dedupeKey: `unique-${i}`,
      });
    }
    await flushTurn();
    expect(calls).toBe(initial + 3);

    // unique-1 was evicted (LRU size 2) → processed again.
    await dispatcher.invalidate({
      target: 'notification',
      identityScope: 'id-1',
      source: 'event-bus',
      dedupeKey: 'unique-1',
    });
    await flushTurn();
    expect(calls).toBe(initial + 4);

    // But a fresh duplicate within the window is suppressed.
    await dispatcher.invalidate({
      target: 'notification',
      identityScope: 'id-1',
      source: 'event-bus',
      dedupeKey: 'unique-1',
    });
    await flushTurn();
    expect(calls).toBe(initial + 4);
    unsubscribe();
  });

  it('fails closed on empty identity — no invalidation and no global key fallback', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let calls = 0;
    const key = notificationQueryKeys.unread('id-1');
    const { unsubscribe } = observeActive(queryClient, key, async () => {
      calls++;
      return { count: calls };
    });
    await flushTurn();
    const initial = calls;

    const dispatcher = createServerStateInvalidationDispatcher(queryClient);
    await dispatcher.invalidate({
      target: 'notification',
      identityScope: '',
      source: 'event-bus',
    });
    await flushTurn();

    expect(calls).toBe(initial);
    expect(warn).toHaveBeenCalled();
    unsubscribe();
    warn.mockRestore();
  });
});

describe('invalidation-dispatcher — active/inactive refetch & identity clearing', () => {
  let queryClient: QueryClient;

  beforeEach(() => {
    queryClient = createTestServerQueryClient();
  });

  afterEach(() => {
    queryClient.clear();
    vi.restoreAllMocks();
  });

  it('refetches active queries once and only marks inactive queries stale', async () => {
    const activeKey = notificationQueryKeys.list('id-1', { page: 1, limit: 20 });
    const inactiveKey = notificationQueryKeys.list('id-1', { page: 2, limit: 20 });
    let activeCalls = 0;
    let inactiveCalls = 0;

    const { unsubscribe } = observeActive(queryClient, activeKey, async () => {
      activeCalls++;
      return { items: [], total: 0 };
    });
    await queryClient.fetchQuery({
      queryKey: inactiveKey,
      queryFn: async () => {
        inactiveCalls++;
        return { items: [], total: 0 };
      },
    });
    await flushTurn();
    expect(activeCalls).toBe(1);
    expect(inactiveCalls).toBe(1);

    const dispatcher = createServerStateInvalidationDispatcher(queryClient);
    await dispatcher.invalidate({
      target: 'notification',
      identityScope: 'id-1',
      source: 'event-bus',
    });
    await flushTurn();

    // Active refetched; inactive untouched but marked invalidated/stale.
    expect(activeCalls).toBe(2);
    expect(inactiveCalls).toBe(1);
    expect(queryClient.getQueryState(inactiveKey)?.isInvalidated).toBe(true);
    unsubscribe();
  });

  it('clearIdentity removes pilot keys for that identity only', async () => {
    const dispatcher = createServerStateInvalidationDispatcher(queryClient);
    const keyA = notificationQueryKeys.unread('id-a');
    const keyB = notificationQueryKeys.unread('id-b');
    await queryClient.fetchQuery({ queryKey: keyA, queryFn: async () => 1 });
    await queryClient.fetchQuery({ queryKey: keyB, queryFn: async () => 2 });

    dispatcher.clearIdentity('id-a');

    expect(queryClient.getQueryState(keyA)).toBeUndefined();
    expect(queryClient.getQueryState(keyB)).not.toBeUndefined();
  });

  it('clearIdentity drops only the switched identity label catalog cache', async () => {
    const dispatcher = createServerStateInvalidationDispatcher(queryClient);
    const labelA = labelCatalogQueryKeys.identity('id-a');
    const labelB = labelCatalogQueryKeys.identity('id-b');
    await queryClient.fetchQuery({ queryKey: labelA, queryFn: async () => ['a'] });
    await queryClient.fetchQuery({ queryKey: labelB, queryFn: async () => ['b'] });

    dispatcher.clearIdentity('id-a');

    expect(queryClient.getQueryState(labelA)).toBeUndefined();
    expect(queryClient.getQueryData(labelB)).toEqual(['b']);
  });

  it('re-sends events after clearIdentity (dedupe records are dropped)', async () => {
    const dispatcher = createServerStateInvalidationDispatcher(queryClient);
    const intent: ServerStateInvalidation = {
      target: 'notification',
      identityScope: 'id-1',
      source: 'event-bus',
      dedupeKey: 'same-op',
    };

    await dispatcher.invalidate(intent);
    dispatcher.clearIdentity('id-1');
    await dispatcher.invalidate(intent);

    expect(queryClient.getQueryState(notificationQueryKeys.unread('id-1'))).toBeUndefined();
  });
});

describe('invalidation-dispatcher — post-flush subscribers', () => {
  let queryClient: QueryClient;

  beforeEach(() => {
    queryClient = createTestServerQueryClient();
  });

  afterEach(() => {
    queryClient.clear();
    vi.restoreAllMocks();
  });

  it('invalidates copied facts once when plan writes and synced occurrences overlap, isolating identities', async () => {
    const dispatcher = createServerStateInvalidationDispatcher(queryClient);
    const task = taskOccurrenceQueryKeys.range('id-1', 10, 20, true);
    const calendar = scheduleCalendarQueryKeys.entries('id-1');
    const other = taskOccurrenceQueryKeys.range('id-2', 10, 20);
    for (const key of [task, calendar, other]) queryClient.setQueryData(key, []);
    const listener = vi.fn();
    dispatcher.subscribe(listener);
    await Promise.all([
      dispatcher.invalidate({ target: 'task-plan', identityScope: 'id-1', source: 'mutation' }),
      dispatcher.invalidate({
        target: 'task-occurrence',
        identityScope: 'id-1',
        source: 'powersync',
      }),
      dispatcher.invalidate({
        target: 'schedule-calendar',
        identityScope: 'id-1',
        source: 'powersync',
      }),
    ]);
    expect(queryClient.getQueryState(task)?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(calendar)?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(other)?.isInvalidated).toBe(false);
    expect(listener.mock.calls.map(([event]) => event.target).sort()).toEqual([
      'schedule-calendar',
      'task-occurrence',
      'task-plan',
    ]);
  });

  it('cancels in-flight owner reads before a subscriber can join the obsolete request', async () => {
    const dispatcher = createServerStateInvalidationDispatcher(queryClient);
    const queryKey = scheduleCalendarQueryKeys.entries('id-1');
    let finish!: (rows: string[]) => void;
    const before = queryClient
      .fetchQuery({
        queryKey,
        queryFn: () =>
          new Promise<string[]>((resolve) => {
            finish = resolve;
          }),
      })
      .catch(() => undefined);
    let after!: Promise<string[]>;
    dispatcher.subscribe(() => {
      after = queryClient.fetchQuery({ queryKey, queryFn: async () => ['current'] });
    });
    await dispatcher.invalidate({
      target: 'schedule-calendar',
      identityScope: 'id-1',
      source: 'powersync',
    });
    finish(['stale']);
    await before;
    await expect(after).resolves.toEqual(['current']);
    expect(queryClient.getQueryData(queryKey)).toEqual(['current']);
  });

  it('notifies once per merged identity+target batch', async () => {
    const dispatcher = createServerStateInvalidationDispatcher(queryClient);
    const listener = vi.fn();
    const stop = dispatcher.subscribe(listener);

    const first = dispatcher.invalidate({
      target: 'routine-upcoming',
      identityScope: 'id-1',
      source: 'mutation',
    });
    const second = dispatcher.invalidate({
      target: 'routine-upcoming',
      identityScope: 'id-1',
      source: 'powersync',
    });
    await Promise.all([first, second]);

    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith({
      target: 'routine-upcoming',
      identityScope: 'id-1',
    });

    stop();
  });

  it('keeps targets and identities separate for consumers that filter', async () => {
    const dispatcher = createServerStateInvalidationDispatcher(queryClient);
    const listener = vi.fn();
    const stop = dispatcher.subscribe(listener);

    await Promise.all([
      dispatcher.invalidate({ target: 'notification', identityScope: 'id-1', source: 'event-bus' }),
      dispatcher.invalidate({
        target: 'routine-upcoming',
        identityScope: 'id-1',
        source: 'reconnect',
      }),
      dispatcher.invalidate({
        target: 'routine-upcoming',
        identityScope: 'id-2',
        source: 'reconnect',
      }),
    ]);

    expect(listener.mock.calls.map(([event]) => event)).toEqual([
      { target: 'notification', identityScope: 'id-1' },
      { target: 'routine-upcoming', identityScope: 'id-1' },
      { target: 'routine-upcoming', identityScope: 'id-2' },
    ]);
    stop();
  });

  it('does not notify for dedupe-suppressed duplicates, failures or identity clearing', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const dispatcher = createServerStateInvalidationDispatcher(queryClient);
    const listener = vi.fn();
    const stop = dispatcher.subscribe(listener);

    await dispatcher.invalidate({
      target: 'routine-upcoming',
      identityScope: 'id-1',
      source: 'powersync',
      dedupeKey: 'table-change-1',
    });
    await dispatcher.invalidate({
      target: 'routine-upcoming',
      identityScope: 'id-1',
      source: 'powersync',
      dedupeKey: 'table-change-1',
    });
    await dispatcher.invalidate({
      target: 'routine-upcoming',
      identityScope: '',
      source: 'mutation',
    });
    dispatcher.clearIdentity('id-1');

    expect(listener).toHaveBeenCalledTimes(1);
    stop();
    warn.mockRestore();
  });

  it('stops delivering after unsubscribe', async () => {
    const dispatcher = createServerStateInvalidationDispatcher(queryClient);
    const listener = vi.fn();
    const stop = dispatcher.subscribe(listener);
    stop();

    await dispatcher.invalidate({
      target: 'routine-upcoming',
      identityScope: 'id-1',
      source: 'mutation',
    });

    expect(listener).not.toHaveBeenCalled();
  });
});
