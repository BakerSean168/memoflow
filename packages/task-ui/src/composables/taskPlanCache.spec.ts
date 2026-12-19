import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TaskPlanClientDTO } from '@memoflow/task-contracts';
import { createTestServerStateRuntime } from '@task-ui-test-host/platform/server-state';
import { taskPlanQueryKeys } from '@task-ui-test-host/platform/server-state/query-keys';
import {
  patchTaskPlanEverywhere,
  restoreTaskPlanSnapshot,
  snapshotTaskPlanCache,
  waitForTaskPlanQuery,
} from './taskPlanCache';

const SCOPE = 'identity-1';

function template(overrides: Partial<TaskPlanClientDTO> = {}): TaskPlanClientDTO {
  return {
    id: 'template-1' as TaskPlanClientDTO['id'],
    identityId: SCOPE as TaskPlanClientDTO['identityId'],
    name: 'Draft',
    description: null,
    schedule: {
      kind: 'OneTime',
      date: '2026-09-10',
      timing: { kind: 'AllDay' },
    },
    reminderConfig: null,
    importance: 'Moderate',
    goalBinding: null,
    checklist: [],
    labels: [],
    status: 'Active',
    outcome: 'Open',
    completionPolicy: 'AllOccurrences',
    closedAt: null,
    archivedAt: null,
    abandonedReason: null,
    version: 1,
    createdAt: 1,
    updatedAt: 1,
    deletedAt: null,
    occurrenceCount: 0,
    completedOccurrenceCount: 0,
    pendingOccurrenceCount: 0,
    ...overrides,
  } as TaskPlanClientDTO;
}

describe('taskPlanCache — snapshot/restore residue-free rollback (P1-1)', () => {
  afterEach(() => vi.useRealTimers());

  it('restore removes a detail key that the optimistic patch created', () => {
    const runtime = createTestServerStateRuntime();
    const tpl = template();
    const listKey = taskPlanQueryKeys.list(SCOPE, { page: 1, limit: 20 });
    const detailKey = taskPlanQueryKeys.detail(SCOPE, tpl.id);
    runtime.queryClient.setQueryData(listKey, { templates: [tpl], total: 1 });
    expect(runtime.queryClient.getQueryData(detailKey)).toBeUndefined();

    // The optimistic mutation snapshots, then patches everywhere (which creates detail).
    const snapshot = snapshotTaskPlanCache(runtime.queryClient, SCOPE, taskPlanQueryKeys);
    patchTaskPlanEverywhere(
      runtime.queryClient,
      SCOPE,
      { ...tpl, name: 'Optimistic' },
      taskPlanQueryKeys,
    );
    expect(runtime.queryClient.getQueryData(detailKey)?.name).toBe('Optimistic');

    // Rollback restores the snapshot and drops the newly-created detail key.
    restoreTaskPlanSnapshot(runtime.queryClient, SCOPE, snapshot, taskPlanQueryKeys);
    expect(runtime.queryClient.getQueryData(detailKey)).toBeUndefined();
    const listData = runtime.queryClient.getQueryData(listKey) as {
      templates: TaskPlanClientDTO[];
    };
    expect(listData.templates[0].name).toBe('Draft');
  });

  it('restore keeps pre-existing keys that were not touched by the optimistic patch', () => {
    const runtime = createTestServerStateRuntime();
    const tpl = template();
    const listKey = taskPlanQueryKeys.list(SCOPE, { page: 1, limit: 20 });
    const otherKey = taskPlanQueryKeys.list(SCOPE, { page: 2, limit: 20 });
    runtime.queryClient.setQueryData(listKey, { templates: [tpl], total: 1 });
    runtime.queryClient.setQueryData(otherKey, { templates: [], total: 0 });

    const snapshot = snapshotTaskPlanCache(runtime.queryClient, SCOPE, taskPlanQueryKeys);
    patchTaskPlanEverywhere(
      runtime.queryClient,
      SCOPE,
      { ...tpl, name: 'Optimistic' },
      taskPlanQueryKeys,
    );
    restoreTaskPlanSnapshot(runtime.queryClient, SCOPE, snapshot, taskPlanQueryKeys);

    // The untouched page-2 list key survives the rollback.
    expect(runtime.queryClient.getQueryData(otherKey)).toEqual({ templates: [], total: 0 });
  });
});

describe('taskPlanCache — waitForTaskPlanQuery terminal states (P2-1)', () => {
  afterEach(() => vi.useRealTimers());

  it('resolves when the query reaches success', async () => {
    const runtime = createTestServerStateRuntime();
    const key = taskPlanQueryKeys.list(SCOPE, { page: 1, limit: 20 });
    const fetch = vi.fn(async () => ({ templates: [], total: 0 }));
    runtime.queryClient.setQueryData(key, { templates: [], total: 0 });

    await expect(waitForTaskPlanQuery(runtime.queryClient, key)).resolves.toBeUndefined();
    void fetch;
  });

  it('resolves (settles) when the query reaches error instead of hanging forever', async () => {
    const runtime = createTestServerStateRuntime();
    const key = taskPlanQueryKeys.list(SCOPE, { page: 1, limit: 20 });
    await runtime.queryClient
      .fetchQuery({
        queryKey: key,
        queryFn: async () => {
          throw new Error('backend down');
        },
      })
      .catch(() => {
        // fetchQuery rejects on error; the query itself is now in the error state.
      });

    await expect(waitForTaskPlanQuery(runtime.queryClient, key)).resolves.toBeUndefined();
  });

  it('resolves when the query is removed before reaching success', async () => {
    const runtime = createTestServerStateRuntime();
    const key = taskPlanQueryKeys.list(SCOPE, { page: 1, limit: 20 });
    // Create the query (still fetching), then remove it — the waiter must settle.
    const waiter = waitForTaskPlanQuery(runtime.queryClient, key);
    void runtime.queryClient.prefetchQuery({
      queryKey: key,
      queryFn: async () => new Promise(() => {}), // never resolves → stays pending
    });
    runtime.queryClient.removeQueries({ queryKey: key });
    await expect(waiter).resolves.toBeUndefined();
  });
});
