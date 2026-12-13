import { computed, onScopeDispose, ref, watch } from 'vue';
import { hashKey } from '@tanstack/vue-query';
import type { TaskOccurrenceClientDTO } from '@memoflow/task-contracts';
import { taskUiHost } from '../task-ui-host';
import { countOpenTaskOccurrences } from '../utils/task-occurrence-presentation';
import { useTaskOccurrences } from './useTaskOccurrences';

/**
 * Shell capsule badge count derived from the canonical Today task read.
 *
 * "未完成待办" is the number of today's (and open overdue) occurrences still
 * Pending or InProgress. It subscribes to the same date-range query cache entry
 * as `useTaskToday`, so completing or reopening an occurrence in any surface
 * (which patches that entry) moves the badge immediately; the minute tick is
 * only a compensation for day rollover and missed invalidations (audit 12).
 */
export function useTaskCapsuleCount() {
  const operations = useTaskOccurrences();
  const runtime = taskUiHost.useServerStateRuntime();
  const resolveIdentityScope = taskUiHost.useServerStateIdentityScope();
  const instances = ref<TaskOccurrenceClientDTO[]>([]);
  let request = 0;
  let activeKeyHash: string | null = null;

  // Same caliber as Today (#1305): unresolved occurrences only, deduped by id so a
  // merged read can never inflate the badge.
  const count = computed(() => countOpenTaskOccurrences(instances.value));

  const unsubscribe = runtime.queryClient.getQueryCache().subscribe((event) => {
    if (event.type !== 'updated' || activeKeyHash === null) return;
    if (hashKey(event.query.queryKey) !== activeKeyHash) return;
    const data = event.query.state.data;
    if (Array.isArray(data)) instances.value = data as TaskOccurrenceClientDTO[];
  });

  async function load(force = false): Promise<void> {
    const version = ++request;
    const now = Date.now();
    const start = taskUiHost.startOfDayMs(now);
    const end = taskUiHost.endOfDayMs(now);
    activeKeyHash = hashKey(
      taskUiHost.taskOccurrenceQueryKeys.range(resolveIdentityScope(), start, end, true),
    );
    try {
      const next = await operations.fetchInstancesByDateRange(start, end, {
        force,
        includeOverdueOpen: true,
      });
      if (version === request) instances.value = next ?? [];
    } catch {
      // Keep the last projection; a failed background read must not zero the badge.
    }
  }

  watch(resolveIdentityScope, () => void load(), { immediate: true });

  const tick = setInterval(() => void load(), 60_000);
  onScopeDispose(
    runtime.dispatcher.subscribe(({ target, identityScope }) => {
      if (target === 'task-occurrence' && identityScope === resolveIdentityScope()) void load();
    }),
  );
  onScopeDispose(() => {
    request += 1;
    activeKeyHash = null;
    unsubscribe();
    clearInterval(tick);
  });

  return { count, load };
}
