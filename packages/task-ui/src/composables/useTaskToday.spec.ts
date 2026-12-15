import { ref } from 'vue';
import { flushPromises } from '@vue/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ok } from '@memoflow/transport-contracts/result';
import type { TaskOccurrenceClientDTO, TaskPlanClientDTO } from '@memoflow/task-contracts';
import { createTestServerStateRuntime } from '@task-ui-test-host/platform/server-state';
import {
  taskOccurrenceQueryKeys,
  taskPlanQueryKeys,
} from '@task-ui-test-host/platform/server-state/query-keys';
import { startOfDayMs, endOfDayMs } from '@task-ui-test-host/shared/utils/product-time';
import { mountTaskComposable } from './taskQueryTestUtils';
import { taskUiHost } from '../task-ui-host';
import { useTaskCapsuleCount } from './useTaskCapsuleCount';
import { useTaskOccurrences } from './useTaskOccurrences';
import { useTaskToday } from './useTaskToday';
import { installTaskUiHost } from '@task-ui-test-host/di/task-ui-host';
installTaskUiHost();

vi.mock('vue-sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

function occurrence(id: string, planId: string, dueAt = Date.now(), status = 'Pending') {
  return { id, planId, dueAt, status, isOverdue: false } as TaskOccurrenceClientDTO;
}
function plan(id: string) {
  return { id, name: `Plan ${id}` } as TaskPlanClientDTO;
}
function service() {
  return {
    listPlans: vi.fn(),
    listOccurrencesByDateRange: vi
      .fn()
      .mockResolvedValue(
        ok([
          occurrence('a', 'outside-page'),
          occurrence('b', 'outside-page'),
          occurrence('overdue', 'older-plan', startOfDayMs(Date.now()) - 1),
        ]),
      ),
    getPlan: vi.fn(async (id: string) => ok(plan(id))),
  };
}

describe('canonical Task Today projection', () => {
  afterEach(() => vi.useRealTimers());

  it('does not resurrect yesterday’s Pending after a Today refresh when Planner still owns its week', async () => {
    const now = Date.now();
    const yesterday = startOfDayMs(now) - 1;
    const old = occurrence('old', 'older', yesterday);
    const current = occurrence('current', 'active', now);
    const owner = service();
    owner.listOccurrencesByDateRange.mockResolvedValue(ok([old, current]));
    const { api } = mountTaskComposable(
      () => ({ week: useTaskOccurrences(), today: useTaskToday(), badge: useTaskCapsuleCount() }),
      { service: owner },
    );
    await api.week.fetchInstancesByDateRange(
      startOfDayMs(yesterday),
      endOfDayMs(now + 5 * 86_400_000),
    );
    await api.today.load();
    expect(api.badge.count.value).toBe(2);
    expect(api.today.instances.value).toEqual([old, current]);

    // The remote device completed yesterday’s row; no desktop invalidation on Web.
    owner.listOccurrencesByDateRange.mockResolvedValueOnce(ok([current]));
    await api.today.load(true);
    expect(api.today.instances.value).toEqual([current]);
    expect(api.today.templates.value.map((item) => item.id)).toEqual(['active']);
    expect(api.badge.count.value).toBe(1);
    expect(api.week.instances.value).toEqual([old, current]);
  });

  it('moves a stable occurrence across warm Today and tomorrow keys in both directions without a tick', async () => {
    const now = Date.now();
    const tomorrow = endOfDayMs(now) + 1;
    const scheduled = (at: number): TaskOccurrenceClientDTO => ({
      ...occurrence('same-id', 'active', at),
      occurrenceKey: 'stable-key',
      scheduleSnapshot: {
        date: taskUiHost.getProductTime().calendar.toYmd(at),
        timing: { kind: 'AllDay' },
      },
    });
    const current = scheduled(now);
    const moved = scheduled(tomorrow);
    const owner = { ...service(), rescheduleOccurrence: vi.fn() };
    owner.listOccurrencesByDateRange.mockImplementation((start: number) =>
      Promise.resolve(ok(start === tomorrow ? [] : [current])),
    );
    const { api, runtime } = mountTaskComposable(
      () => ({
        week: useTaskOccurrences(),
        next: useTaskOccurrences(),
        today: useTaskToday(),
        badge: useTaskCapsuleCount(),
      }),
      { service: owner },
    );
    await api.week.fetchInstancesByDateRange(startOfDayMs(now), endOfDayMs(now + 6 * 86_400_000));
    await api.next.fetchInstancesByDateRange(tomorrow, endOfDayMs(tomorrow));
    await api.today.load();
    expect(api.badge.count.value).toBe(1);
    const stale = taskOccurrenceQueryKeys.range('identity-1', startOfDayMs(now), endOfDayMs(now));
    runtime.queryClient.setQueryData(stale, [current]);
    await runtime.queryClient.invalidateQueries({
      queryKey: stale,
      exact: true,
      refetchType: 'none',
    });

    async function drag(row: TaskOccurrenceClientDTO, expectedVersion: number) {
      owner.rescheduleOccurrence.mockResolvedValueOnce(ok(row));
      await api.week.rescheduleOccurrence(String(row.id), {
        scheduleSnapshot: row.scheduleSnapshot,
        expectedVersion,
      });
    }
    await drag(moved, 1);
    expect(api.badge.count.value).toBe(0);
    expect(api.today.instances.value).toEqual([]);
    expect(api.next.instances.value).toEqual([moved]);
    expect(api.week.instances.value).toEqual([moved]);
    expect(runtime.queryClient.getQueryState(stale)?.isInvalidated).toBe(true);
    await drag(current, 2);
    expect(api.badge.count.value).toBe(1);
    expect(api.today.instances.value).toEqual([current]);
    expect(api.next.instances.value).toEqual([]);
    expect(api.week.instances.value).toEqual([current]);
    expect(owner.listOccurrencesByDateRange).toHaveBeenCalledTimes(3);
  });

  it('switches mounted Today and badge together at the product-day boundary', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    const midnight = endOfDayMs(Date.now()) + 1;
    vi.setSystemTime(midnight - 30_000);
    const owner = service();
    owner.listOccurrencesByDateRange.mockResolvedValueOnce(ok([occurrence('old', 'past')]));
    const { api } = mountTaskComposable(
      () => ({ today: useTaskToday(), badge: useTaskCapsuleCount() }),
      { service: owner },
    );
    await api.today.load();
    expect(api.badge.count.value).toBe(1);
    owner.listOccurrencesByDateRange.mockResolvedValue(
      ok([occurrence('new', 'active', midnight), occurrence('next', 'active', midnight)]),
    );
    await vi.advanceTimersByTimeAsync(60_000);
    await flushPromises();
    expect(owner.listOccurrencesByDateRange).toHaveBeenLastCalledWith(
      midnight,
      endOfDayMs(midnight),
      { includeOverdueOpen: true },
    );
    expect(api.today.instances.value.map((row) => row.id)).toEqual(['new', 'next']);
    expect(api.today.templates.value.map((row) => row.id)).toEqual(['active']);
    expect(api.badge.count.value).toBe(2);
  });

  it('keeps loading a new Today range after an unrelated Planner read finishes', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    const midnight = endOfDayMs(Date.now()) + 1;
    vi.setSystemTime(midnight - 30_000);
    const owner = service();
    const { api } = mountTaskComposable(
      () => ({ today: useTaskToday(), planner: useTaskOccurrences() }),
      { service: owner },
    );
    await api.today.load();
    expect(api.today.templates.value.length).toBeGreaterThan(0);

    let finishToday!: (result: ReturnType<typeof ok<TaskOccurrenceClientDTO[]>>) => void;
    owner.listOccurrencesByDateRange.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishToday = resolve;
        }),
    );
    await vi.advanceTimersByTimeAsync(60_000);
    const tomorrow = endOfDayMs(midnight) + 1;
    await api.planner.fetchInstancesByDateRange(tomorrow, endOfDayMs(tomorrow));
    expect(api.today.instances.value).toEqual([]);
    expect(api.today.isLoading.value).toBe(true);

    finishToday(ok([occurrence('new', 'active', midnight)]));
    await flushPromises();
    expect(api.today.instances.value.map((row) => row.id)).toEqual(['new']);
    expect(api.today.isLoading.value).toBe(false);
  });

  it('refreshes occurrences and referenced plan details while the quick panel stays mounted', async () => {
    const owner = service();
    const runtime = createTestServerStateRuntime();
    const { api } = mountTaskComposable(useTaskToday, { service: owner, runtime });
    await api.load();
    owner.listOccurrencesByDateRange.mockResolvedValueOnce(ok([occurrence('new', 'added')]));
    await runtime.dispatcher.invalidate({
      target: 'task-occurrence',
      identityScope: 'identity-1',
      source: 'powersync',
    });
    await flushPromises();
    expect(api.instances.value.map((item) => item.id)).toEqual(['new']);
    expect(api.templates.value.map((item) => item.id)).toEqual(['added']);
    expect(owner.listOccurrencesByDateRange).toHaveBeenCalledTimes(2);
  });

  it('shares bounded day + overdue reads and distinct referenced details across quick hosts, never a Plan list', async () => {
    const owner = service();
    const runtime = createTestServerStateRuntime();
    const first = mountTaskComposable(useTaskToday, { service: owner, runtime });
    const second = mountTaskComposable(useTaskToday, { service: owner, runtime });
    await Promise.all([first.api.load(), second.api.load()]);
    expect(owner.listOccurrencesByDateRange).toHaveBeenCalledExactlyOnceWith(
      startOfDayMs(Date.now()),
      endOfDayMs(Date.now()),
      { includeOverdueOpen: true },
    );
    expect(owner.listPlans).not.toHaveBeenCalled();
    expect(owner.getPlan.mock.calls.map(([id]) => id).sort()).toEqual([
      'older-plan',
      'outside-page',
    ]);
    expect(first.api.templates.value.map((item) => item.id)).toEqual([
      'outside-page',
      'older-plan',
    ]);
    expect(first.api.instances.value.map((item) => item.id)).toContain('overdue');
    expect(
      runtime.queryClient.getQueryData(taskPlanQueryKeys.detail('identity-1', 'outside-page')),
    ).toEqual(plan('outside-page'));
    await second.api.load();
    expect(owner.listOccurrencesByDateRange).toHaveBeenCalledTimes(1);
    expect(owner.getPlan).toHaveBeenCalledTimes(2);
    await first.api.load(true);
    expect(owner.listOccurrencesByDateRange).toHaveBeenCalledTimes(2);
    expect(owner.getPlan).toHaveBeenCalledTimes(4);
  });

  it('excludes completed overdue and future facts if another store consumer changes the range', async () => {
    const owner = service();
    owner.listOccurrencesByDateRange.mockResolvedValue(
      ok([
        occurrence('today', 'p'),
        occurrence('completed-old', 'p', startOfDayMs(Date.now()) - 1, 'Completed'),
        occurrence('future', 'p', endOfDayMs(Date.now()) + 1),
      ]),
    );
    const { api } = mountTaskComposable(useTaskToday, { service: owner });
    await api.load();
    expect(api.instances.value.map((item) => item.id)).toEqual(['today']);
  });

  it('keeps a failed Today read visible after another surface successfully reads its own range', async () => {
    const owner = service();
    const { api } = mountTaskComposable(
      () => ({ today: useTaskToday(), planner: useTaskOccurrences() }),
      { service: owner },
    );
    owner.listOccurrencesByDateRange.mockRejectedValueOnce(new Error('offline'));
    await api.today.load();
    const error = api.today.error.value;
    expect(error).toBeTruthy();

    const tomorrow = endOfDayMs(Date.now()) + 1;
    await api.planner.fetchInstancesByDateRange(tomorrow, endOfDayMs(tomorrow));
    expect(api.today.error.value).toBe(error);

    await api.today.load(true);
    expect(api.today.error.value).toBeNull();
  });

  it('surfaces referenced-Plan failure and retries without resurrecting the capped list', async () => {
    const owner = service();
    owner.getPlan.mockRejectedValueOnce(new Error('offline'));
    const { api } = mountTaskComposable(useTaskToday, { service: owner });
    await api.load();
    expect(api.error.value).toBe('Could not load task templates');
    expect(api.isLoading.value).toBe(false);
    await api.load(true);
    expect(api.error.value).toBeNull();
    expect(api.templates.value).toHaveLength(2);
    expect(owner.listPlans).not.toHaveBeenCalled();
  });

  it('suppresses pending old identity details after scope change', async () => {
    const owner = service();
    let release!: (value: Awaited<ReturnType<typeof owner.getPlan>>) => void;
    owner.getPlan.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    owner.listOccurrencesByDateRange.mockResolvedValue(ok([occurrence('a', 'p')]));
    const identity = ref('identity-a');
    const { api } = mountTaskComposable(useTaskToday, {
      service: owner,
      identityScope: () => identity.value,
    });
    const loading = api.load();
    await flushPromises();
    identity.value = 'identity-b';
    await flushPromises();
    release(ok(plan('p')));
    await loading;
    expect(api.templates.value).toEqual([]);
    expect(api.isLoading.value).toBe(false);
  });
});
