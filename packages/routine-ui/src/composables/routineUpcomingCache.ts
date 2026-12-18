import type { QueryClient } from '@tanstack/vue-query';
import type { RoutineUpcomingOccurrence } from '@memoflow/routine-contracts';
import type { RoutineClientPort } from '@memoflow/routine-client';
import type { RoutineUiHost } from '../routine-ui-host';

export interface FetchRoutineUpcomingCachedInput {
  queryClient: QueryClient;
  identityScope: string;
  service: Pick<RoutineClientPort, 'getUpcomingOccurrences'>;
  start: number;
  end: number;
  limit?: number;
  force?: boolean;
  includeElapsed?: boolean;
}

/**
 * Host capabilities the shared Routine occurrence read needs. Passed explicitly
 * instead of read from a module singleton so the read stays pure and each
 * renderer instance supplies its own scoped host (#1677 决策 2).
 */
export type RoutineUpcomingCacheHost = Pick<
  RoutineUiHost,
  'routineUpcomingQueryKeys' | 'ROUTINE_UPCOMING_STALE_TIME_MS'
>;

/**
 * Identity/range-scoped Routine occurrence read shared by the header capsule and Planner.
 * QueryClient owns freshness/in-flight dedupe so Popover unmounts never reset the cache.
 */
export async function fetchRoutineUpcomingCached(
  input: FetchRoutineUpcomingCachedInput,
  host: RoutineUpcomingCacheHost,
): Promise<RoutineUpcomingOccurrence[]> {
  const limit = input.limit ?? 500;
  const now = Date.now();
  return input.queryClient.fetchQuery<RoutineUpcomingOccurrence[]>({
    queryKey: [
      ...host.routineUpcomingQueryKeys.range(input.identityScope, input.start, input.end, limit),
      ...(input.includeElapsed ? ['elapsed'] : []),
    ],
    staleTime: input.force
      ? 0
      : (query) => {
          const occurrences = query.state.data as RoutineUpcomingOccurrence[] | undefined;
          const nextDue = occurrences?.reduce(
            (nearest, occurrence) =>
              occurrence.timingStatus === 'scheduled'
                ? Math.min(nearest, occurrence.occurrenceAt)
                : nearest,
            Infinity,
          );
          return Math.min(
            host.ROUTINE_UPCOMING_STALE_TIME_MS,
            Math.max(0, (nextDue ?? Infinity) - now),
          );
        },
    queryFn: async () => {
      const result = await input.service.getUpcomingOccurrences({
        start: input.start,
        end: input.end,
        limit,
        ...(input.includeElapsed ? { includeElapsed: true } : {}),
      });
      if (!result.ok) throw result.error;
      return result.data.occurrences;
    },
  });
}
