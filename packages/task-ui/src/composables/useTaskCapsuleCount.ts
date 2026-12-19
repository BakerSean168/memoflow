import { computed, onScopeDispose, watch } from 'vue';
import { useTaskUiHost } from '../task-ui-host';
import { countOpenTaskOccurrences } from '../utils/task-occurrence-presentation';
import { useTaskTodayRange } from './useTaskToday';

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
  const taskHost = useTaskUiHost();
  const { instances, read: load } = useTaskTodayRange();
  const runtime = taskHost.useServerStateRuntime();
  const resolveIdentityScope = taskHost.useServerStateIdentityScope();
  // Same caliber as Today (#1305): unresolved occurrences only, deduped by id so a
  // merged read can never inflate the badge.
  const count = computed(() => countOpenTaskOccurrences(instances.value));

  watch([resolveIdentityScope, taskHost.productTimeRevision], () => void load(), {
    immediate: true,
  });

  const tick = setInterval(() => void load(), 60_000);
  onScopeDispose(
    runtime.dispatcher.subscribe(({ target, identityScope }) => {
      if (target === 'task-occurrence' && identityScope === resolveIdentityScope()) void load();
    }),
  );
  onScopeDispose(() => clearInterval(tick));

  return { count, load };
}
