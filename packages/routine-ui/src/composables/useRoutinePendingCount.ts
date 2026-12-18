import { computed, onScopeDispose, ref, watch } from 'vue';
import type { RoutineUpcomingOccurrence } from '@memoflow/routine-contracts';
import { useRoutineUiHost } from '../routine-ui-host';
import { fetchRoutineUpcomingCached } from './routineUpcomingCache';
import { isRoutinePending } from './routinePending';
import { useRoutineUpcomingInvalidation } from './useRoutineUpcomingInvalidation';

/**
 * Shell capsule badge count derived from the same owner read the Routine capsule uses.
 *
 * "待处理" uses the shared isRoutinePending projection — the same predicate
 * the expanded panel groups by — so badge and panel always agree. Reads
 * through the shared identity/range query cache and refreshes on the
 * routine invalidation channel, like every other Routine surface.
 */
export function useRoutinePendingCount() {
  const routineHost = useRoutineUiHost();
  const service = routineHost.useStrictInject(routineHost.ROUTINE_SERVICE_KEY, 'RoutineService');
  const runtime = routineHost.useServerStateRuntime();
  const resolveIdentityScope = routineHost.useServerStateIdentityScope();
  const occurrences = ref<RoutineUpcomingOccurrence[]>([]);
  let request = 0;

  const count = computed(() => occurrences.value.filter(isRoutinePending).length);

  async function load(force = false): Promise<void> {
    const identityScope = resolveIdentityScope();
    if (!identityScope) {
      occurrences.value = [];
      return;
    }
    const version = ++request;
    const now = Date.now();
    try {
      const next = await fetchRoutineUpcomingCached(
        {
          queryClient: runtime.queryClient,
          identityScope,
          service,
          start: routineHost.startOfDayMs(now),
          end: routineHost.endOfDayMs(now),
          limit: 500,
          includeElapsed: true,
          force,
        },
        routineHost,
      );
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
