import { routineRecurrenceViolation } from '@memoflow/routine-contracts';
import {
  asInstant,
  createTimeContext,
  createTimeFacade,
  isIanaTimeZoneId,
  type Hm,
  type Instant,
  type RecurrenceEnginePort,
  type RecurrenceFrequency,
  type RecurrenceSchedule,
  type RecurrenceWeekday,
  type TimeZoneId,
  type Ymd,
} from '@memoflow/time';

/**
 * Timing truth is explicit in the trigger type itself.
 *
 * WallClock -> durable Scheduler.
 * Elapsed -> owner derives from anchor semantics:
 *   - routine-activation / last-satisfied -> durable Scheduler
 *   - profile-activation -> deterministic local runtime
 * ActiveUsage -> deterministic local runtime because it consumes device activity.
 */
export type RoutineTimingOwner = 'scheduler' | 'local-runtime';

export const ROUTINE_TRIGGER_TYPES = ['WallClock', 'Elapsed', 'ActiveUsage'] as const;
export type RoutineTriggerType = (typeof ROUTINE_TRIGGER_TYPES)[number];

export interface WallClockRecurrence {
  startDate: Ymd;
  frequency: RecurrenceFrequency;
  interval: number;
  byWeekday: readonly RecurrenceWeekday[];
  count: number | null;
  until: Instant | null;
}

export interface WallClockTrigger {
  type: 'WallClock';
  timingOwner: 'scheduler';
  localTime: Hm;
  timeZone: TimeZoneId;
  recurrence: WallClockRecurrence;
}

export type ElapsedAnchor = 'routine-activation' | 'profile-activation' | 'last-satisfied';

export type ElapsedTrigger =
  | {
      type: 'Elapsed';
      timingOwner: 'scheduler';
      durationMs: number;
      anchor: 'routine-activation' | 'last-satisfied';
    }
  | {
      type: 'Elapsed';
      timingOwner: 'local-runtime';
      durationMs: number;
      anchor: 'profile-activation';
    };

export type ActiveUsageAnchor = 'profile-activation' | 'last-satisfied';

export const ROUTINE_BREAK_CREDIT_KINDS = ['Stand', 'Eye', 'Movement'] as const;
export type RoutineBreakCreditKind = (typeof ROUTINE_BREAK_CREDIT_KINDS)[number];

export interface ActiveUsageTrigger {
  type: 'ActiveUsage';
  timingOwner: 'local-runtime';
  requiredActiveMs: number;
  anchor: ActiveUsageAnchor;
  /**
   * W4 consumes this policy using ActivitySensor/IdleSensor. W2 only owns the
   * deterministic business contract; it does not implement desktop sensing.
   */
  naturalBreakCredit: {
    idleDurationMs: number;
    effect: 'satisfy-and-reset';
  } | null;
  /**
   * Explicit semantic compatibility with completed protocol breaks. This is
   * persisted inside trigger_json so local runtimes never infer capability or
   * minimum acceptable break duration from a routine name.
   */
  protocolBreakCredit: {
    kind: RoutineBreakCreditKind;
    minimumBreakMs: number;
  } | null;
}

export type RoutineTrigger = WallClockTrigger | ElapsedTrigger | ActiveUsageTrigger;

export interface CreateWallClockTriggerInput {
  localTime: string;
  timeZone: string;
  recurrence: {
    startDate: string;
    frequency: RecurrenceFrequency;
    interval?: number;
    byWeekday?: readonly RecurrenceWeekday[];
    count?: number | null;
    until?: Instant | number | null;
  };
}

export function createWallClockTrigger(input: CreateWallClockTriggerInput): WallClockTrigger {
  if (!isIanaTimeZoneId(input.timeZone)) {
    throw new TypeError(`Invalid IANA time zone: ${input.timeZone}`);
  }
  // WallClock owns an explicit schedule timezone snapshot. Parsing its Hm/Ymd
  // values must never instantiate the host-local default facade.
  const scheduleTime = createTimeFacade({
    context: createTimeContext({ timeZone: input.timeZone, weekStartsOn: 1 }),
  });
  const localTime = scheduleTime.input.parseTimeValue(input.localTime);
  if (localTime == null) {
    throw new TypeError(`Invalid local time: ${input.localTime}`);
  }
  const startDate = scheduleTime.input.parseDateValue(input.recurrence.startDate);
  if (startDate == null) {
    throw new TypeError(`Invalid recurrence start date: ${input.recurrence.startDate}`);
  }

  const interval = input.recurrence.interval ?? 1;
  assertPositiveInteger(interval, 'recurrence.interval');
  const count = input.recurrence.count ?? null;
  if (count != null) assertPositiveInteger(count, 'recurrence.count');

  const byWeekday = [...(input.recurrence.byWeekday ?? [])];
  for (const weekday of byWeekday) {
    if (!Number.isInteger(weekday) || weekday < 0 || weekday > 6) {
      throw new TypeError(`Invalid recurrence weekday: ${weekday}`);
    }
  }

  const until = normalizeInstant(input.recurrence.until ?? null, 'recurrence.until');
  const trigger: WallClockTrigger = {
    type: 'WallClock',
    timingOwner: 'scheduler',
    localTime,
    timeZone: input.timeZone,
    recurrence: {
      startDate,
      frequency: input.recurrence.frequency,
      interval,
      byWeekday,
      count,
      until,
    },
  };
  assertValidRoutineTrigger(trigger);
  return trigger;
}

/**
 * Domain write gate shared by every constructor and updater. Transport schemas
 * already reject these shapes; this guard keeps the owner model correct even
 * when a caller supplies an already-typed DTO.
 */
export function assertValidRoutineTrigger(trigger: RoutineTrigger | null): void {
  if (trigger?.type !== 'WallClock') return;
  const violation = routineRecurrenceViolation(trigger.recurrence);
  if (violation != null) throw new TypeError(violation);
}

export function createElapsedTrigger(input: {
  durationMs: number;
  anchor?: ElapsedAnchor;
}): ElapsedTrigger {
  assertPositiveFinite(input.durationMs, 'durationMs');
  const anchor = input.anchor ?? 'last-satisfied';
  return anchor === 'profile-activation'
    ? {
        type: 'Elapsed',
        timingOwner: 'local-runtime',
        durationMs: input.durationMs,
        anchor,
      }
    : {
        type: 'Elapsed',
        timingOwner: 'scheduler',
        durationMs: input.durationMs,
        anchor,
      };
}

export function createActiveUsageTrigger(input: {
  requiredActiveMs: number;
  anchor?: ActiveUsageAnchor;
  naturalBreakCredit?: {
    idleDurationMs: number;
  } | null;
  protocolBreakCredit?: {
    kind: RoutineBreakCreditKind;
    minimumBreakMs: number;
  } | null;
}): ActiveUsageTrigger {
  assertPositiveFinite(input.requiredActiveMs, 'requiredActiveMs');
  if (input.naturalBreakCredit) {
    assertPositiveFinite(
      input.naturalBreakCredit.idleDurationMs,
      'naturalBreakCredit.idleDurationMs',
    );
  }
  if (input.protocolBreakCredit) {
    if (!ROUTINE_BREAK_CREDIT_KINDS.includes(input.protocolBreakCredit.kind)) {
      throw new TypeError(`Invalid protocol break credit kind: ${input.protocolBreakCredit.kind}`);
    }
    assertPositiveFinite(
      input.protocolBreakCredit.minimumBreakMs,
      'protocolBreakCredit.minimumBreakMs',
    );
  }
  return {
    type: 'ActiveUsage',
    timingOwner: 'local-runtime',
    requiredActiveMs: input.requiredActiveMs,
    anchor: input.anchor ?? 'last-satisfied',
    naturalBreakCredit: input.naturalBreakCredit
      ? {
          idleDurationMs: input.naturalBreakCredit.idleDurationMs,
          effect: 'satisfy-and-reset',
        }
      : null,
    protocolBreakCredit: input.protocolBreakCredit ? { ...input.protocolBreakCredit } : null,
  };
}

export function toRecurrenceSchedule(trigger: WallClockTrigger): RecurrenceSchedule {
  return {
    ...trigger.recurrence,
    localTime: trigger.localTime,
    timeZone: trigger.timeZone,
  };
}

/** WallClock recurrence calculation is exclusively delegated to Wave 1's port. */
export function nextWallClockOccurrence(
  engine: RecurrenceEnginePort,
  trigger: WallClockTrigger,
  after: Instant,
  inclusive = false,
): Instant | null {
  return engine.next(toRecurrenceSchedule(trigger), after, inclusive);
}

export function wallClockOccurrencesBetween(
  engine: RecurrenceEnginePort,
  trigger: WallClockTrigger,
  range: { from: Instant; to: Instant; inclusive?: boolean },
): Instant[] {
  return engine.between(toRecurrenceSchedule(trigger), range);
}

export type DurableRoutineTrigger =
  | WallClockTrigger
  | Extract<ElapsedTrigger, { timingOwner: 'scheduler' }>;

export function requiresDurableScheduleProjection(
  trigger: RoutineTrigger,
): trigger is DurableRoutineTrigger {
  return trigger.timingOwner === 'scheduler';
}

export function timingOwnerOf(trigger: RoutineTrigger): RoutineTimingOwner {
  return trigger.timingOwner;
}

export type TemporaryOverrideSource = 'user' | 'ai' | 'runtime';

/**
 * Temporary state is separate from long-lived trigger configuration.
 * Snooze/suppress therefore never rewrite WallClock.localTime or interval.
 */
/**
 * A snooze bound to one explicit occurrence. The bound occurrence is delayed
 * to `snoozeUntil` and re-presented then — even when it has not been
 * materialized yet (snoozed before its due time) — while every other
 * occurrence of the routine keeps its own schedule. An unbound snooze is a
 * routine-wide pause and re-presents nothing.
 */
export interface RoutineSnoozeOccurrenceBinding {
  occurrenceKey: string;
  /** Original scheduled due instant of the bound occurrence. */
  dueAt: Instant;
}

export interface RoutineTemporaryOverride {
  snoozeUntil: Instant | null;
  snoozeOccurrence: RoutineSnoozeOccurrenceBinding | null;
  suppressUntil: Instant | null;
  overrideIntervalMs: number | null;
  expiresAt: Instant;
  reason: string;
  source: TemporaryOverrideSource;
}

export function createTemporaryOverride(input: {
  snoozeUntil?: Instant | number | null;
  snoozeOccurrence?: {
    occurrenceKey: string;
    dueAt: Instant | number;
  } | null;
  suppressUntil?: Instant | number | null;
  overrideIntervalMs?: number | null;
  expiresAt: Instant | number;
  reason: string;
  source: TemporaryOverrideSource;
}): RoutineTemporaryOverride {
  const reason = input.reason.trim();
  if (!reason) throw new TypeError('TemporaryOverride reason must not be empty');
  if (input.overrideIntervalMs != null) {
    assertPositiveFinite(input.overrideIntervalMs, 'overrideIntervalMs');
  }
  const expiresAt = normalizeInstant(input.expiresAt, 'expiresAt');
  if (expiresAt == null) throw new TypeError('expiresAt is required');
  const snoozeUntil = normalizeInstant(input.snoozeUntil ?? null, 'snoozeUntil');
  const suppressUntil = normalizeInstant(input.suppressUntil ?? null, 'suppressUntil');
  if (snoozeUntil != null && Number(snoozeUntil) > Number(expiresAt)) {
    throw new TypeError('snoozeUntil must not exceed expiresAt');
  }
  if (suppressUntil != null && Number(suppressUntil) > Number(expiresAt)) {
    throw new TypeError('suppressUntil must not exceed expiresAt');
  }
  if (snoozeUntil == null && suppressUntil == null && input.overrideIntervalMs == null) {
    throw new TypeError('TemporaryOverride must define at least one temporary effect');
  }
  let snoozeOccurrence: RoutineSnoozeOccurrenceBinding | null = null;
  if (input.snoozeOccurrence != null) {
    if (snoozeUntil == null) {
      throw new TypeError('snoozeOccurrence requires snoozeUntil');
    }
    const occurrenceKey = input.snoozeOccurrence.occurrenceKey.trim();
    if (!occurrenceKey) throw new TypeError('snoozeOccurrence.occurrenceKey must not be empty');
    const dueAt = normalizeInstant(input.snoozeOccurrence.dueAt, 'snoozeOccurrence.dueAt');
    if (dueAt == null) throw new TypeError('snoozeOccurrence.dueAt is required');
    if (Number(dueAt) >= Number(snoozeUntil)) {
      throw new TypeError('snoozeOccurrence.dueAt must precede snoozeUntil');
    }
    snoozeOccurrence = { occurrenceKey, dueAt };
  }
  return {
    snoozeUntil,
    snoozeOccurrence,
    suppressUntil,
    overrideIntervalMs: input.overrideIntervalMs ?? null,
    expiresAt,
    reason,
    source: input.source,
  };
}

export function createSnoozeOverride(input: {
  now: Instant | number;
  durationMs: number;
  reason: string;
  source?: TemporaryOverrideSource;
  snoozeOccurrence?: {
    occurrenceKey: string;
    dueAt: Instant | number;
  } | null;
}): RoutineTemporaryOverride {
  assertPositiveFinite(input.durationMs, 'durationMs');
  const now = normalizeInstant(input.now, 'now');
  if (now == null) throw new TypeError('now is required');
  const snoozeUntil = asInstant(Number(now) + input.durationMs);
  return createTemporaryOverride({
    snoozeUntil,
    snoozeOccurrence: input.snoozeOccurrence ?? null,
    expiresAt: snoozeUntil,
    reason: input.reason,
    source: input.source ?? 'user',
  });
}

/**
 * Canonical gate contribution consumed by evaluateRoutineEffectiveEnabled.
 * Expired overrides are neutral. Active snooze/suppress closes the gate.
 */
export function temporaryOverrideAllowsExecution(
  override: RoutineTemporaryOverride | null,
  now: Instant,
): boolean {
  if (!override) return true;
  const nowMs = Number(now);
  if (nowMs >= Number(override.expiresAt)) return true;
  if (override.snoozeUntil != null && nowMs < Number(override.snoozeUntil)) return false;
  if (override.suppressUntil != null && nowMs < Number(override.suppressUntil)) return false;
  return true;
}

function normalizeInstant(value: Instant | number | null, field: string): Instant | null {
  if (value == null) return null;
  if (!Number.isFinite(Number(value))) {
    throw new TypeError(`${field} must be a finite epoch-ms Instant`);
  }
  return asInstant(Number(value));
}

function assertPositiveInteger(value: number, field: string): void {
  if (!Number.isInteger(value) || value <= 0) {
    throw new TypeError(`${field} must be a positive integer`);
  }
}

function assertPositiveFinite(value: number, field: string): void {
  if (!Number.isFinite(value) || value <= 0) {
    throw new TypeError(`${field} must be a positive finite number`);
  }
}
