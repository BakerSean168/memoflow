import type { RoutineUpcomingOccurrence } from '@memoflow/routine-contracts';

/**
 * The one pending ("待处理") projection for Routine capsule surfaces.
 * The badge count, the expanded panel grouping and its header count must
 * all derive from this predicate so they can never disagree item by item.
 */
export function isRoutinePending(row: Pick<RoutineUpcomingOccurrence, 'timingStatus'>): boolean {
  return (
    row.timingStatus === 'awaiting-completion' ||
    row.timingStatus === 'overdue' ||
    row.timingStatus === 'due'
  );
}
