import { computed, onScopeDispose, ref, watch } from 'vue';
import type { TaskOccurrenceClientDTO } from '@memoflow/task-contracts';
import { taskUiHost } from '../task-ui-host';
import { countOpenTaskOccurrences } from '../utils/task-occurrence-presentation';
import { useTaskOccurrences } from './useTaskOccurrences';

/**
 * Shell capsule badge count derived from the canonical Today task read.
 *
 * "未完成待办" is the number of today's (and open overdue) occurrences still
 * Pending or InProgress. It reads through the same date-range query as
 * `useTaskToday` but keeps its own snapshot, because the shared Task store can be
 * repainted by other Planner consumers with a different range.
 */
export function useTaskCapsuleCount() {
  const operations = useTaskOccurrences();
  const resolveIdentityScope = taskUiHost.useServerStateIdentityScope();
  const instances = ref<TaskOccurrenceClientDTO[]>([]);
  let request = 0;

  // Same caliber as Today (#1305): unresolved occurrences only, deduped by id so a
  // merged read can never inflate the badge.
  const count = computed(() => countOpenTaskOccurrences(instances.value));

  async function load(force = false): Promise<void> {
    const version = ++request;
    const now = Date.now();
    try {
      const next = await operations.fetchInstancesByDateRange(
        taskUiHost.startOfDayMs(now),
        taskUiHost.endOfDayMs(now),
        { force, includeOverdueOpen: true },
      );
      if (version === request) instances.value = next ?? [];
    } catch {
      // Keep the last projection; a failed background read must not zero the badge.
    }
  }

  watch(resolveIdentityScope, () => void load(), { immediate: true });

  const tick = setInterval(() => void load(), 60_000);
  onScopeDispose(() => {
    request += 1;
    clearInterval(tick);
  });

  return { count, load };
}
