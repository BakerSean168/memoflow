import { type RoutineOccurrenceResolutionState } from '@memoflow/routine-contracts';
import { asInstant, type Instant } from '@memoflow/time';
import { derivePrefixedId } from '@memoflow/utils/shared';

import type { ElapsedTrigger, RoutineTemporaryOverride, RoutineTrigger } from './trigger';

export interface DurableElapsedOccurrenceSnapshot {
  readonly occurrenceKey: string;
  readonly sourceRevision: string | null;
  readonly resolutionState: RoutineOccurrenceResolutionState;
  readonly resolvedAt: Instant | number | null;
}

export interface DurableElapsedNextOccurrence {
  readonly occurrenceKey: string;
  readonly dueAt: Instant;
  readonly runAt: Instant;
  readonly anchorAt: Instant;
  readonly anchorRevision: string;
  readonly generation: number;
}

function generationFromKey(occurrenceKey: string): number | null {
  const suffix = occurrenceKey.slice(occurrenceKey.lastIndexOf(':') + 1);
  const generation = Number(suffix);
  return Number.isInteger(generation) && generation > 0 ? generation : null;
}

/**
 * The next epoch's identity is derived from the occurrence that was completed,
 * never from the moment it was completed. Two devices that finish the same
 * offline occurrence at different times must mint the same next occurrence key.
 */
function satisfiedAnchorRevision(satisfied: DurableElapsedOccurrenceSnapshot): string {
  const stableId = derivePrefixedId('ElapsedSatisfied', [satisfied.occurrenceKey]);
  return `satisfied-${stableId.slice('ElapsedSatisfied_'.length)}`;
}

/** Occurrence-key namespace owned by one Elapsed schedule revision. */
export function elapsedOccurrenceNamespace(
  routineId: string,
  scheduleRevision?: string | null,
): string {
  return (
    'routine:' +
    routineId +
    ':elapsed:' +
    (scheduleRevision == null ? '' : 'revision-' + encodeURIComponent(scheduleRevision) + ':')
  );
}

/**
 * The one Open occurrence belonging to the current Elapsed plan. Runtime and
 * preview projections must select through here: an Open left behind by a
 * previous trigger type or schedule revision is history, never the current
 * reminder, even though it still exists as a fact.
 */
export function selectCurrentElapsedOpenOccurrence<
  T extends {
    readonly occurrenceKey: string;
    readonly triggerKind: string;
    readonly resolutionState: RoutineOccurrenceResolutionState;
  },
>(
  occurrences: readonly T[],
  input: { readonly routineId: string; readonly scheduleRevision: string | null },
): T | null {
  const namespace =
    input.scheduleRevision == null
      ? null
      : elapsedOccurrenceNamespace(input.routineId, input.scheduleRevision);
  return (
    occurrences.find(
      (occurrence) =>
        occurrence.resolutionState === 'Open' &&
        occurrence.triggerKind === 'Elapsed' &&
        (namespace == null || occurrence.occurrenceKey.startsWith(namespace)),
    ) ?? null
  );
}

function delayedRunAt(dueAt: Instant, override: RoutineTemporaryOverride | null): Instant {
  if (!override) return dueAt;
  const dueMs = Number(dueAt);
  if (dueMs >= Number(override.expiresAt)) return dueAt;

  const blockingEnds = [override.snoozeUntil, override.suppressUntil]
    .filter((value): value is Instant => value != null && Number(value) > dueMs)
    .map(Number);
  if (blockingEnds.length === 0) return dueAt;
  return asInstant(Math.min(Number(override.expiresAt), Math.max(...blockingEnds)));
}

/**
 * Computes the one durable Scheduler intent for an Elapsed trigger.
 *
 * Scheduler-owned Elapsed waits for business resolution before creating the
 * next occurrence. last-satisfied resets the anchor on completion, while
 * routine-activation preserves the durable activation boundary and advances
 * the generation number.
 */
export function computeDurableElapsedNextOccurrence(input: {
  readonly scheduleRevision?: string;
  readonly routineId: string;
  readonly trigger: Extract<ElapsedTrigger, { timingOwner: 'scheduler' }>;
  readonly activatedAt: Date | Instant | number | null;
  readonly occurrences: readonly DurableElapsedOccurrenceSnapshot[];
  readonly temporaryOverride?: RoutineTemporaryOverride | null;
}): DurableElapsedNextOccurrence | null {
  const activatedAtMs =
    input.activatedAt instanceof Date ? input.activatedAt.getTime() : Number(input.activatedAt);
  if (!Number.isFinite(activatedAtMs)) return null;

  const namespace = elapsedOccurrenceNamespace(input.routineId, input.scheduleRevision);
  const occurrences =
    input.scheduleRevision == null
      ? input.occurrences
      : input.occurrences.filter((occurrence) => occurrence.occurrenceKey.startsWith(namespace));

  // An unresolved occurrence owns the reminder across anchor changes, including
  // completion facts synced from another host. Do not arm a second occurrence
  // merely because last-satisfied selected a different anchor revision.
  if (occurrences.some((occurrence) => occurrence.resolutionState === 'Open')) {
    return null;
  }

  const satisfied = [...occurrences]
    .filter(
      (occurrence) =>
        occurrence.resolutionState === 'Satisfied' &&
        occurrence.resolvedAt != null &&
        Number(occurrence.resolvedAt) >= activatedAtMs,
    )
    .sort((a, b) => Number(b.resolvedAt) - Number(a.resolvedAt))[0];

  const useSatisfiedAnchor =
    input.trigger.anchor === 'last-satisfied' && satisfied?.resolvedAt != null;
  const anchorAt = asInstant(useSatisfiedAnchor ? Number(satisfied!.resolvedAt) : activatedAtMs);
  const anchorRevision = useSatisfiedAnchor
    ? satisfiedAnchorRevision(satisfied!)
    : 'activation-' + Number(anchorAt);

  const prefix = namespace + anchorRevision + ':';
  const matching = occurrences
    .map((occurrence) => ({
      occurrence,
      generation: generationFromKey(occurrence.occurrenceKey),
    }))
    .filter(
      (
        entry,
      ): entry is {
        occurrence: DurableElapsedOccurrenceSnapshot;
        generation: number;
      } => entry.generation != null && entry.occurrence.occurrenceKey.startsWith(prefix),
    )
    .sort((a, b) => b.generation - a.generation);

  const latestResolvedAt = matching
    .map((entry) => entry.occurrence.resolvedAt)
    .filter((value): value is Instant | number => value != null)
    .map(Number)
    .sort((a, b) => b - a)[0];
  const nextByHistory = (matching[0]?.generation ?? 0) + 1;
  const nextByResolution =
    latestResolvedAt == null
      ? 1
      : Math.floor(Math.max(0, latestResolvedAt - Number(anchorAt)) / input.trigger.durationMs) + 1;
  const generation = Math.max(nextByHistory, nextByResolution);
  const dueAt = asInstant(Number(anchorAt) + input.trigger.durationMs * generation);
  const runAt = delayedRunAt(dueAt, input.temporaryOverride ?? null);
  return {
    occurrenceKey: prefix + generation,
    dueAt,
    runAt,
    anchorAt,
    anchorRevision,
    generation,
  };
}

/** Canonical scheduling identity; presentation fields never participate. */
export function computeRoutineScheduleRevision(input: {
  readonly trigger: RoutineTrigger;
  readonly activatedAt: Date | Instant | number | null;
}): string {
  const trigger = input.trigger;
  const boundary = input.activatedAt == null ? null : Number(input.activatedAt);
  const schedule =
    trigger.type === 'WallClock'
      ? [
          trigger.type,
          trigger.localTime,
          trigger.timeZone,
          trigger.recurrence.startDate,
          trigger.recurrence.frequency,
          trigger.recurrence.interval,
          [...new Set(trigger.recurrence.byWeekday)].sort(),
          trigger.recurrence.count,
          trigger.recurrence.until,
        ]
      : trigger.type === 'Elapsed'
        ? [trigger.type, trigger.durationMs, trigger.anchor]
        : [
            trigger.type,
            trigger.requiredActiveMs,
            trigger.anchor,
            trigger.naturalBreakCredit,
            trigger.protocolBreakCredit,
          ];
  return JSON.stringify([boundary, schedule]);
}

/** Deterministic presentation slots for an unfinished Elapsed occurrence.
 * Reuse the business item until completion, like snooze, without accumulating
 * missed notifications. Restart and sync derive the same slot from facts.
 */
export function computeElapsedPresentationSlot(input: {
  readonly becameDueAt: number;
  readonly durationMs: number;
  readonly at: number;
  readonly temporaryOverride?: RoutineTemporaryOverride | null;
}): { currentAt: number; nextAt: number; snoozed: boolean } {
  const snoozeAt = Number(input.temporaryOverride?.snoozeUntil ?? 0);
  const anchorAt = Math.max(input.becameDueAt, snoozeAt);
  const generation = Math.max(0, Math.floor((input.at - anchorAt) / input.durationMs));
  const currentAt = anchorAt + generation * input.durationMs;
  return {
    currentAt,
    nextAt: input.at < anchorAt ? anchorAt : currentAt + input.durationMs,
    snoozed: snoozeAt >= input.becameDueAt && generation === 0,
  };
}
