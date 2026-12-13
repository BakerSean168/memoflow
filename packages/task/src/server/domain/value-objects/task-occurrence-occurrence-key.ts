import type { Ymd } from '@memoflow/shared-primitives';
import { createTimeFacade, type TimeContext } from '@memoflow/time';

/** A one-time execution is identified by its plan, not a movable calendar day. */
export function oneTimeOccurrenceKey(planId: string): string {
  return planId + ':once';
}

export function taskOccurrenceSlotDate(occurrenceKey: string, scheduleDate: Ymd): Ymd {
  return occurrenceKey.endsWith(':once')
    ? scheduleDate
    : (occurrenceKey.slice(occurrenceKey.lastIndexOf(':') + 1) as Ymd);
}

/** Canonical deterministic occurrence identity: `{planId}:{slotDate}` — the original
 * recurrence slot. Immutable across reschedules; scheduleDate is the movable fact. */
export function buildTaskOccurrenceOccurrenceKeyFromDate(
  planId: string,
  scheduleDate: Ymd,
): string {
  return `${planId}:${scheduleDate}`;
}

/** Explicit-context compatibility helper for pre-TASK-7306 callers. */
export function startOfLocalDay(value: number, timeContext: TimeContext): number {
  return createTimeFacade({ context: timeContext }).calendar.startOfDay(value);
}

/** Context-scoped YYYY-MM-DD (never ambient host-local). */
export function toLocalDateKey(dayStartMs: number, timeContext: TimeContext): Ymd {
  return createTimeFacade({ context: timeContext }).calendar.toYmd(dayStartMs);
}

export function buildTaskOccurrenceOccurrenceKey(
  planId: string,
  occurrenceDate: number,
  timeContext: TimeContext,
): string {
  return buildTaskOccurrenceOccurrenceKeyFromDate(
    planId,
    toLocalDateKey(startOfLocalDay(occurrenceDate, timeContext), timeContext),
  );
}
