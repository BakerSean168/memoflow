import { flushPromises } from '@vue/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ok } from '@memoflow/transport-contracts/result';
import type { TaskOccurrenceClientDTO } from '@memoflow/task-contracts';
import { endOfDayMs, startOfDayMs } from '@task-ui-test-host/shared/utils/product-time';
import { mountTaskComposable } from './taskQueryTestUtils';
import { useTaskCapsuleCount } from './useTaskCapsuleCount';
import { taskUiHost } from '../task-ui-host';
import { installTaskUiHost } from '@task-ui-test-host/di/task-ui-host';
installTaskUiHost();

vi.mock('vue-sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

function occurrence(
  id: string,
  overrides: Partial<TaskOccurrenceClientDTO> = {},
): TaskOccurrenceClientDTO {
  return {
    id,
    planId: 'plan-a',
    dueAt: Date.now() + 3_600_000,
    status: 'Pending',
    isOverdue: false,
    ...overrides,
  } as TaskOccurrenceClientDTO;
}

describe('Task capsule badge count', () => {
  afterEach(() => vi.useRealTimers());

  it('reads the same bounded day + historical open range as Today', async () => {
    const listOccurrencesByDateRange = vi.fn().mockResolvedValue(ok([]));
    mountTaskComposable(useTaskCapsuleCount, {
      service: { listOccurrencesByDateRange },
    });
    await flushPromises();

    expect(listOccurrencesByDateRange).toHaveBeenCalledWith(
      startOfDayMs(Date.now()),
      endOfDayMs(Date.now()),
      { includeOverdueOpen: true },
    );
  });

  it('counts unresolved history plus today, deduped, excluding terminal facts (#1305/#915)', async () => {
    const history = occurrence('history', {
      dueAt: Date.now() - 4 * 86_400_000,
      isOverdue: true,
    });
    const today = occurrence('today');
    const inProgress = occurrence('in-progress', { status: 'InProgress' });
    const completed = occurrence('completed', { status: 'Completed' });
    const missed = occurrence('missed', { status: 'Missed' });
    const skipped = occurrence('skipped', { status: 'Skipped' });
    const { api } = mountTaskComposable(useTaskCapsuleCount, {
      service: {
        listOccurrencesByDateRange: vi
          .fn()
          .mockResolvedValue(ok([history, history, today, inProgress, completed, missed, skipped])),
      },
    });
    await flushPromises();

    expect(api.count.value).toBe(3);
  });

  it('keeps the last projection when the owner read fails instead of zeroing the badge', async () => {
    const listOccurrencesByDateRange = vi
      .fn()
      .mockResolvedValueOnce(ok([occurrence('today')]))
      .mockRejectedValueOnce(new Error('offline'));
    const { api } = mountTaskComposable(useTaskCapsuleCount, {
      service: { listOccurrencesByDateRange },
    });
    await flushPromises();
    expect(api.count.value).toBe(1);

    await api.load(true);
    expect(api.count.value).toBe(1);
  });

  it('re-reads after a plan mutation without a clock tick and ignores another identity', async () => {
    const listOccurrencesByDateRange = vi
      .fn()
      .mockResolvedValueOnce(ok([]))
      .mockResolvedValueOnce(ok([occurrence('new')]));
    const { api, runtime } = mountTaskComposable(useTaskCapsuleCount, {
      service: { listOccurrencesByDateRange },
    });
    await flushPromises();
    expect(api.count.value).toBe(0);
    await runtime.dispatcher.invalidate({
      target: 'task-plan',
      identityScope: 'identity-2',
      source: 'powersync',
    });
    expect(listOccurrencesByDateRange).toHaveBeenCalledTimes(1);
    await runtime.dispatcher.invalidate({
      target: 'task-plan',
      identityScope: 'identity-1',
      source: 'mutation',
    });
    await flushPromises();
    expect(listOccurrencesByDateRange).toHaveBeenCalledTimes(2);
    expect(api.count.value).toBe(1);
  });

  it('moves immediately when the Today range cache is patched by a completion (audit 12)', async () => {
    const today = occurrence('today');
    const { api, runtime } = mountTaskComposable(useTaskCapsuleCount, {
      service: {
        listOccurrencesByDateRange: vi.fn().mockResolvedValue(ok([today])),
      },
    });
    await flushPromises();
    expect(api.count.value).toBe(1);

    // Same patch updateInstanceProjection applies after completing in the panel.
    runtime.queryClient.setQueriesData<TaskOccurrenceClientDTO[]>(
      { queryKey: taskUiHost.taskOccurrenceQueryKeys.ranges('identity-1') },
      (current) =>
        current?.map((item) =>
          item.id === today.id ? { ...item, status: 'Completed' as const } : item,
        ) ?? current,
    );

    expect(api.count.value).toBe(0);
  });
});
