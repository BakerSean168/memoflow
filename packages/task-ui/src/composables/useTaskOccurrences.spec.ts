import { defineComponent, h } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import { createI18n } from 'vue-i18n';
import { VueQueryPlugin } from '@tanstack/vue-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ok } from '@memoflow/transport-contracts/result';
import type { TaskOccurrenceClientDTO, TaskPlanClientDTO } from '@memoflow/task-contracts';
import { createTestPinia } from '@memoflow/test-utils';
import { TASK_SERVICE_KEY } from '@task-ui-test-host/di/keys';
import {
  createTestServerStateRuntime,
  SERVER_STATE_IDENTITY_SCOPE_KEY,
  SERVER_STATE_RUNTIME_KEY,
} from '@task-ui-test-host/platform/server-state';
import { TASK_OCCURRENCE_STALE_TIME_MS } from '@task-ui-test-host/platform/server-state/query-policy';
import {
  taskOccurrenceQueryKeys,
  taskPlanQueryKeys,
} from '@task-ui-test-host/platform/server-state/query-keys';
import { useTaskStore } from '../stores/task-store';
import { useTaskOccurrences } from './useTaskOccurrences';
import { installTaskUiHost } from '@task-ui-test-host/di/task-ui-host';
installTaskUiHost();

vi.mock('vue-sonner', () => ({
  toast: { error: vi.fn(), success: vi.fn() },
}));

const i18n = createI18n({
  legacy: false,
  locale: 'en-US',
  messages: {
    'en-US': {
      errors: { unknown: 'Unknown error' },
      task: {
        error: {
          operationFailed: 'Operation failed',
          completeFailed: 'Complete failed',
          completeSuccess: 'Completed',
          uncompleteFailed: 'Undo failed',
          uncompleteSuccess: 'Restored',
          markMissedFailed: 'Mark missed failed',
          markMissedSuccess: 'Marked missed',
          loadTemplatesFailed: 'Template refresh failed',
        },
      },
    },
  },
});

function instance(
  status: TaskOccurrenceClientDTO['status'],
  overrides: Partial<TaskOccurrenceClientDTO> = {},
): TaskOccurrenceClientDTO {
  const now = Date.now();
  const result =
    status === 'Completed'
      ? {
          kind: 'Completed' as const,
          recordedAt: now,
          actualDurationMinutes: null,
          note: null,
          rating: null,
        }
      : status === 'Missed'
        ? { kind: 'Missed' as const, recordedAt: now, reason: null }
        : status === 'Skipped'
          ? { kind: 'Skipped' as const, recordedAt: now, reason: null }
          : null;
  return {
    id: 'instance-a' as TaskOccurrenceClientDTO['id'],
    planId: 'template-a' as TaskOccurrenceClientDTO['planId'],
    identityId: 'identity-1' as TaskOccurrenceClientDTO['identityId'],
    occurrenceKey: 'template-a:2026-09-13',
    scheduleSnapshot: {
      date: '2026-09-13' as TaskOccurrenceClientDTO['scheduleSnapshot']['date'],
      timing: { kind: 'AllDay' },
    },
    importanceSnapshot: 'Moderate',
    status,
    actualStartAt: null,
    result,
    checklistState: [],
    dueAt: now,
    isOverdue: false,
    version: 1,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
    ...overrides,
  };
}

function template(completionRate: number): TaskPlanClientDTO {
  return {
    id: 'template-a',
    name: 'Daily plan',
    completionRate,
  } as TaskPlanClientDTO;
}

function mountComposable(resolveIdentityScope = () => 'identity-1') {
  const completed = instance('Completed');
  const pending = instance('Pending');
  const missed = instance('Missed');
  const service = {
    completeOccurrence: vi.fn().mockResolvedValue(ok(completed)),
    uncompleteOccurrence: vi.fn().mockResolvedValue(ok(pending)),
    markOccurrenceMissed: vi.fn().mockResolvedValue(ok(missed)),
    setOccurrenceChecklistItem: vi.fn().mockResolvedValue(
      ok(
        instance('Pending', {
          version: 2,
          checklistState: [
            {
              definitionId: 'check-1',
              titleSnapshot: 'Prepare evidence',
              orderSnapshot: 0,
              completed: true,
              completedAt: Date.now(),
            },
          ],
        }),
      ),
    ),
    listOccurrencesByDateRange: vi.fn().mockResolvedValue(ok([instance('Pending')])),
    getPlan: vi
      .fn()
      .mockResolvedValueOnce(ok(template(100)))
      .mockResolvedValueOnce(ok(template(0)))
      .mockResolvedValueOnce(ok(template(25))),
  };
  const runtime = createTestServerStateRuntime();
  const pinia = createTestPinia();
  let composable!: ReturnType<typeof useTaskOccurrences>;

  mount(
    defineComponent({
      setup() {
        composable = useTaskOccurrences();
        return () => h('div');
      },
    }),
    {
      global: {
        plugins: [[VueQueryPlugin, { queryClient: runtime.queryClient }], pinia, i18n],
        provide: {
          [TASK_SERVICE_KEY as symbol]: service,
          [SERVER_STATE_RUNTIME_KEY]: runtime,
          [SERVER_STATE_IDENTITY_SCOPE_KEY]: resolveIdentityScope,
        },
      },
    },
  );

  useTaskStore().setInstances([instance('Pending')]);
  // 模板投影属于 Query Cache authority：预置 detail key。
  runtime.queryClient.setQueryData(
    taskPlanQueryKeys.detail('identity-1', 'template-a'),
    template(0),
  );
  return { composable, service, runtime };
}

describe('useTaskOccurrences template projection refresh', () => {
  beforeEach(() => vi.clearAllMocks());

  it('does not publish a failed range read into a different identity', async () => {
    let identityScope = 'identity-1';
    const { composable, service } = mountComposable(() => identityScope);
    let reject!: () => void;
    service.listOccurrencesByDateRange.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          reject = () =>
            resolve({
              ok: false,
              error: { code: 'INTERNAL_ERROR', message: 'Old identity failure' },
            });
        }),
    );
    const pending = composable.fetchInstancesByDateRange(1000, 2000);
    await vi.waitFor(() => expect(reject).toBeTypeOf('function'));
    identityScope = 'identity-2';
    useTaskStore().setError('Current identity error');
    reject();
    await pending;
    expect(useTaskStore().error).toBe('Current identity error');
  });

  it('does not publish a range response after the renderer identity changes', async () => {
    let identityScope = 'identity-1';
    const { composable, service } = mountComposable(() => identityScope);
    const store = useTaskStore();
    store.setInstances([]);
    let resolve!: (value: ReturnType<typeof ok<ReturnType<typeof entity>[]>>) => void;
    service.listOccurrencesByDateRange.mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    const pending = composable.fetchInstancesByDateRange(1000, 2000);
    await vi.waitFor(() => expect(resolve).toBeTypeOf('function'));
    identityScope = 'identity-2';
    resolve(ok([instance('Pending')]));
    expect(await pending).toEqual([]);
    expect(store.instances).toEqual([]);
  });

  it('refreshes the canonical template projection in the query cache after complete and uncomplete', async () => {
    const { composable, service, runtime } = mountComposable();

    await composable.completeOccurrence('instance-a');
    expect(service.getPlan).toHaveBeenNthCalledWith(1, 'template-a');
    expect(
      runtime.queryClient.getQueryData<TaskPlanClientDTO>(
        taskPlanQueryKeys.detail('identity-1', 'template-a'),
      )?.completionRate,
    ).toBe(100);

    await composable.uncompleteOccurrence('instance-a');
    expect(service.getPlan).toHaveBeenNthCalledWith(2, 'template-a');
    expect(
      runtime.queryClient.getQueryData<TaskPlanClientDTO>(
        taskPlanQueryKeys.detail('identity-1', 'template-a'),
      )?.completionRate,
    ).toBe(0);

    await composable.markOccurrenceMissed('instance-a');
    expect(service.markOccurrenceMissed).toHaveBeenCalledWith('instance-a');
    expect(service.getPlan).toHaveBeenNthCalledWith(3, 'template-a');
    expect(useTaskStore().instances[0]?.status).toBe('Missed');
    expect(
      runtime.queryClient.getQueryData<TaskPlanClientDTO>(
        taskPlanQueryKeys.detail('identity-1', 'template-a'),
      )?.completionRate,
    ).toBe(25);
  });

  it('updates one occurrence checklist snapshot through the owner command and refreshes the plan projection', async () => {
    const { composable, service } = mountComposable();

    const updated = await composable.setOccurrenceChecklistItem('instance-a', {
      definitionId: 'check-1',
      completed: true,
      expectedVersion: 1,
    });

    expect(service.setOccurrenceChecklistItem).toHaveBeenCalledWith('instance-a', {
      definitionId: 'check-1',
      completed: true,
      expectedVersion: 1,
    });
    expect(updated?.checklistState[0]).toMatchObject({
      definitionId: 'check-1',
      completed: true,
    });
    expect(useTaskStore().instances[0]?.checklistState[0]?.completed).toBe(true);
    expect(service.getPlan).toHaveBeenCalledWith('template-a');
  });

  it('shares pending range requests and expires at the Task occurrence policy boundary', async () => {
    const now = 1_800_000_000_000;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    const { composable, service, runtime } = mountComposable();
    let release!: () => void;
    service.listOccurrencesByDateRange.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve(ok([instance('Pending')]));
        }),
    );
    const start = Date.UTC(2026, 8, 28);
    const end = Date.UTC(2026, 8, 29) - 1;
    try {
      const reads = [
        composable.fetchInstancesByDateRange(start, end),
        composable.fetchInstancesByDateRange(start, end),
      ];
      await flushPromises();
      expect(service.listOccurrencesByDateRange).toHaveBeenCalledTimes(1);
      release();
      await Promise.all(reads);
      clock.mockReturnValue(now + TASK_OCCURRENCE_STALE_TIME_MS - 1);
      await composable.fetchInstancesByDateRange(start, end);
      expect(service.listOccurrencesByDateRange).toHaveBeenCalledTimes(1);
      clock.mockReturnValue(now + TASK_OCCURRENCE_STALE_TIME_MS);
      await composable.fetchInstancesByDateRange(start, end);
      expect(service.listOccurrencesByDateRange).toHaveBeenCalledTimes(2);
      expect(service.getPlan).not.toHaveBeenCalled();
    } finally {
      clock.mockRestore();
      runtime.dispose();
    }
  });

  it('deduplicates repeated range reads inside the stale window and only refetches when forced', async () => {
    const { composable, service } = mountComposable();
    const start = Date.UTC(2026, 8, 28, 0, 0, 0, 0);
    const end = Date.UTC(2026, 8, 28, 23, 59, 59, 999);

    await composable.fetchInstancesByDateRange(start, end);
    await composable.fetchInstancesByDateRange(start, end);

    expect(service.listOccurrencesByDateRange).toHaveBeenCalledTimes(1);
    expect(service.listOccurrencesByDateRange).toHaveBeenCalledWith(start, end, {
      includeOverdueOpen: false,
    });

    await composable.fetchInstancesByDateRange(start, end, { force: true });
    expect(service.listOccurrencesByDateRange).toHaveBeenCalledTimes(2);

    await composable.fetchInstancesByDateRange(start, end, { includeOverdueOpen: true });
    expect(service.listOccurrencesByDateRange).toHaveBeenCalledTimes(3);
    expect(service.listOccurrencesByDateRange).toHaveBeenLastCalledWith(start, end, {
      includeOverdueOpen: true,
    });
  });

  it('selects only the narrower range without evicting the week from the query cache', async () => {
    const { composable, service, runtime } = mountComposable();
    const weekInstance = instance('Pending', {
      id: 'instance-week' as TaskOccurrenceClientDTO['id'],
      occurrenceKey: 'template-a:2026-09-28',
      scheduleSnapshot: {
        date: '2026-09-28' as TaskOccurrenceClientDTO['scheduleSnapshot']['date'],
        timing: { kind: 'AllDay' },
      },
    });
    const todayInstance = instance('Pending', {
      id: 'instance-today' as TaskOccurrenceClientDTO['id'],
      occurrenceKey: 'template-a:2026-10-01',
      scheduleSnapshot: {
        date: '2026-10-01' as TaskOccurrenceClientDTO['scheduleSnapshot']['date'],
        timing: { kind: 'AllDay' },
      },
    });
    service.listOccurrencesByDateRange.mockImplementation((start: number) =>
      start === Date.UTC(2026, 8, 28)
        ? Promise.resolve(ok([weekInstance]))
        : Promise.resolve(ok([todayInstance])),
    );
    const weekStart = Date.UTC(2026, 8, 28);
    const weekEnd = Date.UTC(2026, 9, 5);
    const todayStart = Date.UTC(2026, 9, 1);
    const todayEnd = Date.UTC(2026, 9, 2);

    const week = await composable.fetchInstancesByDateRange(weekStart, weekEnd);
    expect(week.map((item) => item.id)).toEqual(['instance-week']);
    const today = await composable.fetchInstancesByDateRange(todayStart, todayEnd);
    expect(today.map((item) => item.id)).toEqual(['instance-today']);
    expect(composable.instances.value).toEqual([todayInstance]);
    const weekKey = taskOccurrenceQueryKeys.range('identity-1', weekStart, weekEnd);
    expect(runtime.queryClient.getQueryData(weekKey)).toEqual([weekInstance]);
    expect(
      runtime.queryClient.getQueryCache().find({ queryKey: weekKey })?.getObserversCount(),
    ).toBe(0);
    await composable.fetchInstancesByDateRange(weekStart, weekEnd);
    expect(composable.instances.value).toEqual([weekInstance]);
    expect(service.listOccurrencesByDateRange).toHaveBeenCalledTimes(2);
  });

  it('keeps historical open facts returned by an includeOverdueOpen read in that range', async () => {
    const { composable, service } = mountComposable();
    const history = instance('Pending', {
      id: 'instance-history' as TaskOccurrenceClientDTO['id'],
      occurrenceKey: 'template-a:2026-09-24',
      dueAt: Date.now() - 4 * 86_400_000,
      isOverdue: true,
    });
    const today = instance('Pending', {
      id: 'instance-today' as TaskOccurrenceClientDTO['id'],
      occurrenceKey: 'template-a:2026-09-29',
    });
    service.listOccurrencesByDateRange.mockResolvedValue(ok([history, today]));
    const start = Date.UTC(2026, 8, 29);
    const end = Date.UTC(2026, 8, 29, 23, 59, 59, 999);

    const rows = await composable.fetchInstancesByDateRange(start, end, {
      includeOverdueOpen: true,
    });

    expect(rows?.map((item) => String(item.id))).toEqual(['instance-history', 'instance-today']);
    expect(composable.instances.value.map((item) => String(item.id))).toEqual(
      expect.arrayContaining(['instance-history', 'instance-today']),
    );
  });

  it('keeps the last good range when the historical read fails, instead of reporting empty', async () => {
    const { composable, service } = mountComposable();
    const store = useTaskStore();
    const history = instance('Pending', {
      id: 'instance-history' as TaskOccurrenceClientDTO['id'],
      occurrenceKey: 'template-a:2026-09-24',
    });
    service.listOccurrencesByDateRange.mockResolvedValueOnce(ok([history]));
    const start = Date.UTC(2026, 8, 29);
    const end = Date.UTC(2026, 8, 29, 23, 59, 59, 999);
    await composable.fetchInstancesByDateRange(start, end, { includeOverdueOpen: true });

    service.listOccurrencesByDateRange.mockRejectedValueOnce(new Error('offline'));
    const failed = await composable.fetchInstancesByDateRange(start, end, {
      includeOverdueOpen: true,
      force: true,
    });

    expect(failed.map((item) => String(item.id))).toContain('instance-history');
    expect(composable.instances.value.map((item) => String(item.id))).toContain('instance-history');
    expect(store.error).toBeTruthy();
  });

  it('drops a removed occurrence even if an inactive invalidated window once referenced it', async () => {
    const { composable, service, runtime } = mountComposable();
    const start = Date.UTC(2026, 8, 13);
    const end = start + 86400000;
    await composable.fetchInstancesByDateRange(start, end, { includeOverdueOpen: true });
    await composable.fetchInstancesByDateRange(start, end + 86400000);
    expect(composable.instances.value).toHaveLength(1);
    await runtime.dispatcher.invalidate({
      target: 'task-occurrence',
      identityScope: 'identity-1',
      source: 'powersync',
    });
    service.listOccurrencesByDateRange.mockResolvedValueOnce(ok([]));
    await composable.fetchInstancesByDateRange(start, end, { includeOverdueOpen: true });
    expect(composable.instances.value).toEqual([]);
  });

  it('drops occurrences absent from a refreshed window, keeps other windows (audit 12)', async () => {
    const { composable, service, runtime } = mountComposable();
    const yesterday = instance('Pending', {
      id: 'instance-yesterday' as TaskOccurrenceClientDTO['id'],
      occurrenceKey: 'template-a:2026-09-12',
    });
    const today = instance('Pending');
    const start = Date.UTC(2026, 8, 13);
    const end = Date.UTC(2026, 8, 13, 23, 59, 59, 999);
    service.listOccurrencesByDateRange.mockResolvedValueOnce(ok([yesterday, today]));
    await composable.fetchInstancesByDateRange(start, end, { includeOverdueOpen: true });
    expect(composable.instances.value.map((item) => String(item.id)).sort()).toEqual([
      'instance-a',
      'instance-yesterday',
    ]);

    // Another window still references yesterday.
    service.listOccurrencesByDateRange.mockResolvedValueOnce(ok([yesterday]));
    await composable.fetchInstancesByDateRange(start - 86_400_000, end - 86_400_000);

    // Yesterday completed on another device: authoritative refresh omits it.
    service.listOccurrencesByDateRange.mockResolvedValueOnce(ok([today]));
    await composable.fetchInstancesByDateRange(start, end, {
      includeOverdueOpen: true,
      force: true,
    });
    expect(composable.instances.value).toEqual([today]);
    const lastDay = taskOccurrenceQueryKeys.range(
      'identity-1',
      start - 86_400_000,
      end - 86_400_000,
    );
    expect(runtime.queryClient.getQueryData(lastDay)).toEqual([yesterday]);

    service.listOccurrencesByDateRange.mockResolvedValueOnce(ok([]));
    await composable.fetchInstancesByDateRange(start - 86_400_000, end - 86_400_000, {
      force: true,
    });
    expect(composable.instances.value).toEqual([]);
    expect(
      runtime.queryClient.getQueryData(
        taskOccurrenceQueryKeys.range('identity-1', start, end, true),
      ),
    ).toEqual([today]);
  });
});
