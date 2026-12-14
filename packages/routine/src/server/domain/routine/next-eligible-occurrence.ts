import { asInstant, type Instant, type RecurrenceEnginePort } from '@memoflow/time';
import {
  nextWallClockOccurrence,
  type RoutineTemporaryOverride,
  type WallClockTrigger,
} from './trigger';

export interface RoutineEligibleOccurrence {
  readonly occurrenceAt: Instant;
  readonly occurrenceKey: string;
}

/**
 * Canonical durable occurrence identity. One occurrence is exactly one
 * scheduled wall-clock instant for one routine — the same key shape used by
 * the scheduled handler fence and the notification idempotency key.
 */
export function buildRoutineOccurrenceKey(routineId: string, occurrenceAt: Instant): string {
  return `routine:${routineId}:oc:${Number(occurrenceAt)}`;
}

const MAX_OCCURRENCE_SCAN = 10_000;

function blockedByOverride(
  override: RoutineTemporaryOverride | null,
  at: Instant,
  occurrenceKey?: string,
): boolean {
  if (!override) return false;
  const atMs = Number(at);
  if (atMs >= Number(override.expiresAt)) return false;
  if (override.snoozeUntil != null && atMs < Number(override.snoozeUntil)) {
    // A bound snooze delays only its own occurrence (projected at
    // snoozeUntil by the caller); an unbound snooze pauses the routine.
    if (override.snoozeOccurrence == null) return true;
    if (occurrenceKey === override.snoozeOccurrence.occurrenceKey) return true;
  }
  if (override.suppressUntil != null && atMs < Number(override.suppressUntil)) return true;
  return false;
}

/**
 * Next durable wall-clock occurrence for a scheduler-owned WallClock trigger.
 *
 * Durable wake-up timing exclusively delegates to RecurrenceEnginePort (Wave 1)
 * and skips candidates inside an active snooze/suppress window. Expired
 * overrides are neutral (see temporaryOverrideAllowsExecution). Returns null
 * when the recurrence is exhausted.
 */
export function computeRoutineNextEligibleOccurrence(input: {
  readonly routineId: string;
  readonly engine: RecurrenceEnginePort;
  readonly trigger: WallClockTrigger;
  readonly after: Instant;
  readonly temporaryOverride?: RoutineTemporaryOverride | null;
}): RoutineEligibleOccurrence | null {
  const { routineId, engine, trigger, after } = input;
  const override = input.temporaryOverride ?? null;

  let cursor = after;
  for (let i = 0; i < MAX_OCCURRENCE_SCAN; i += 1) {
    const candidate = nextWallClockOccurrence(engine, trigger, cursor, false);
    if (candidate === null) return null;
    const occurrenceKey = buildRoutineOccurrenceKey(routineId, candidate);
    if (
      override?.snoozeOccurrence?.occurrenceKey === occurrenceKey &&
      override.snoozeUntil != null &&
      Number(candidate) < Number(override.snoozeUntil)
    ) {
      // The bound occurrence is delayed, not dropped: it becomes eligible at
      // snoozeUntil under its original identity.
      return {
        occurrenceAt: asInstant(Number(override.snoozeUntil)),
        occurrenceKey,
      };
    }
    if (blockedByOverride(override, candidate, occurrenceKey)) {
      cursor = candidate;
      continue;
    }
    return {
      occurrenceAt: asInstant(Number(candidate)),
      occurrenceKey,
    };
  }
  return null;
}
