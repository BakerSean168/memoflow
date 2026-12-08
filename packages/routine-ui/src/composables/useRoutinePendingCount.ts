import { computed, onScopeDispose, ref, watch } from 'vue';
import type { RoutineUpcomingOccurrence } from '@memoflow/routine-contracts';
import { routineUiHost } from '../routine-ui-host';
import { fetchRoutineUpcomingCached } from './routineUpcomingCache';
import { useRoutineUpcomingInvalidation } from './useRoutineUpcomingInvalidation';

/**
 * Shell capsule badge count derived from the same owner read the Routine capsule uses.
 *
 * "待处理" is the count of today's occurrences whose timingStatus is
 * `awaiting-completion` — exactly the number the panel previously showed in its
 * header chip. Reads through the shared identity/range query cache and refreshes
 * on the routine invalidation channel, like every other Routine surface.
 */
export function useRoutinePendingCount() {
  const service = routineUiHost.useStrictInject(
    routineUiHost.ROUTINE_SERVICE_KEY,
    'RoutineService',
  );
  const runtime = routineUiHost.useServerStateRuntime();
  const resolveIdentityScope = routineUiHost.useServerStateIdentityScope();
  const occurrences = ref<RoutineUpcomingOccurrence[]>([]);
  let request = 0;

  const count = computed(
    () => occurrences.value.filter((row) => row.timingStatus === 'awaiting-completion').length,
  );

  async function load(force = false): Promise<void> {
    const identityScope = resolveIdentityScope();
    if (!identityScope) {
      occurrences.value = [];
      return;
    }
    const version = ++request;
    const now = Date.now();
    try {
      const next = await fetchRoutineUpcomingCached({
        queryClient: runtime.queryClient,
        identityScope,
        service,
        start: routineUiHost.startOfDayMs(now),
        end: routineUiHost.endOfDayMs(now),
        limit: 500,
        includeElapsed: true,
        force,
      });
      if (version !== request) return;
      occurrences.value = next;
    } catch {
      // Keep the last owner projection; a failed background read must not zero the badge.
    }
  }

  useRoutineUpcomingInvalidation(() => {
    void load();
  });

  watch(resolveIdentityScope, () => void load(), { immediate: true });

  const tick = setInterval(() => void load(), 60_000);
  onScopeDispose(() => {
    request += 1;
    clearInterval(tick);
  });

  return { count, load };
}
