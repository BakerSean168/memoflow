import { routineUiHost } from '../routine-ui-host';
import type { QueryClient } from '@tanstack/vue-query';
import type { RoutineUpcomingOccurrence } from '@memoflow/routine-contracts';
import type { RoutineClientPort } from '@memoflow/routine-client';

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
 * Identity/range-scoped Routine occurrence read shared by the header capsule and Planner.
 * QueryClient owns freshness/in-flight dedupe so Popover unmounts never reset the cache.
 */
export async function fetchRoutineUpcomingCached(
  input: FetchRoutineUpcomingCachedInput,
): Promise<RoutineUpcomingOccurrence[]> {
  const limit = input.limit ?? 500;
  const now = Date.now();
  return input.queryClient.fetchQuery<RoutineUpcomingOccurrence[]>({
    queryKey: [
      ...routineUiHost.routineUpcomingQueryKeys.range(
        input.identityScope,
        input.start,
        input.end,
        limit,
      ),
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
            routineUiHost.ROUTINE_UPCOMING_STALE_TIME_MS,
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
