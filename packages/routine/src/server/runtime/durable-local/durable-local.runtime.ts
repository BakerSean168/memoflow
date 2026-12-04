import type { RoutineOccurrenceResolutionState } from '@memoflow/routine-contracts';
import {
  asInstant,
  createRecurrenceEngine,
  type Instant,
  type RecurrenceEnginePort,
} from '@memoflow/time';
import { evaluateRoutineEligibility } from '../../domain/routine/effective-enabled';
import {
  computeDurableElapsedNextOccurrence,
  type DurableElapsedOccurrenceSnapshot,
} from '../../domain/routine/durable-elapsed';
import { buildRoutineOccurrenceKey } from '../../domain/routine/next-eligible-occurrence';
import {
  temporaryOverrideAllowsExecution,
  wallClockOccurrencesBetween,
  type ElapsedTrigger,
  type RoutineTemporaryOverride,
  type WallClockTrigger,
} from '../../domain/routine/trigger';

/** Durable triggers a desktop may now execute without the cloud Scheduler. */
export type DurableLocalTrigger =
  | WallClockTrigger
  | Extract<ElapsedTrigger, { timingOwner: 'scheduler' }>;

export interface DurableLocalGateState {
  readonly globalEnabled?: boolean;
  readonly routineEnabled: boolean;
  readonly profileEnabled?: boolean;
  readonly membershipEnabled?: boolean;
  readonly temporaryOverride?: RoutineTemporaryOverride | null;
}

export interface DurableLocalOccurrenceSnapshot {
  readonly occurrenceKey: string;
  readonly triggerKind: 'WallClock' | 'Elapsed';
  readonly sourceRevision: string | null;
  readonly resolutionState: RoutineOccurrenceResolutionState;
  readonly resolvedAt: number | null;
  readonly becameDueAt: number;
}

/**
 * One durable Routine definition projected for local execution. Occurrence
 * history is the authoritative completion fact set; the runtime never keeps a
 * second copy of business state in memory.
 */
export interface DurableLocalRoutineRegistration {
  readonly identityId: string;
  readonly routineId: string;
  readonly routineName: string;
  readonly routineDescription: string | null;
  readonly trigger: DurableLocalTrigger;
  /** Canonical schedule identity (trigger + activation boundary). */
  readonly scheduleRevision: string;
  /** Definition version used as the durable source revision on occurrence facts. */
  readonly sourceRevision: string;
  readonly activatedAt: number | null;
  readonly occurrences: readonly DurableLocalOccurrenceSnapshot[];
  readonly gates: DurableLocalGateState;
}

export interface DurableLocalOccurrenceDue {
  readonly identityId: string;
  readonly routineId: string;
  readonly routineName: string;
  readonly routineDescription: string | null;
  readonly occurrenceKey: string;
  readonly triggerKind: 'WallClock' | 'Elapsed';
  readonly scheduledFor: number;
  readonly dueAt: number;
  readonly sourceRevision: string | null;
  /** Distinct NotificationRequested identity for a snooze re-presentation. */
  readonly notificationOccurrenceKey?: string;
}

export interface CreateDurableLocalRoutineRuntimeOptions {
  /** Serial materializer: ensure the business occurrence and its requested intent atomically. */
  readonly onOccurrenceDue: (event: DurableLocalOccurrenceDue) => void | Promise<void>;
  readonly recurrenceEngine?: RecurrenceEnginePort;
  readonly now?: () => number;
  /** Compensation sweep that also recovers after system sleep. */
  readonly compensationIntervalMs?: number;
  readonly setInterval?: typeof globalThis.setInterval;
  readonly clearInterval?: typeof globalThis.clearInterval;
}

export interface DurableLocalRoutineRuntime {
  readonly isStarted: boolean;
  replaceRegistrations(registrations: readonly DurableLocalRoutineRegistration[]): void;
  /** Re-evaluate immediately; returns after every emitted due event settled. */
  advance(at?: Instant | number): Promise<void>;
  /** Startup/wake recovery entrypoint; identical to advance at the current clock. */
  wake(at?: Instant | number): Promise<void>;
  start(): Promise<void>;
  stop(): void;
}

interface WallClockScan {
  scheduleRevision: string;
  from: number;
}

function isBlockedByOverride(override: RoutineTemporaryOverride | null, at: number): boolean {
  if (!override) return false;
  if (at >= Number(override.expiresAt)) return false;
  if (override.snoozeUntil != null && at < Number(override.snoozeUntil)) return true;
  if (override.suppressUntil != null && at < Number(override.suppressUntil)) return true;
  return false;
}

function eligible(gates: DurableLocalGateState, at: Instant): boolean {
  return evaluateRoutineEligibility({
    globalEnabled: gates.globalEnabled,
    routineEnabled: gates.routineEnabled,
    profileEnabled: gates.profileEnabled,
    membershipEnabled: gates.membershipEnabled,
    temporaryOverrideAllowsExecution: temporaryOverrideAllowsExecution(
      gates.temporaryOverride ?? null,
      at,
    ),
  }).eligible;
}

function openOccurrence(
  registration: DurableLocalRoutineRegistration,
): DurableLocalOccurrenceSnapshot | null {
  return (
    registration.occurrences.find((occurrence) => occurrence.resolutionState === 'Open') ?? null
  );
}

function elapsedSnapshot(
  registration: DurableLocalRoutineRegistration,
): DurableElapsedOccurrenceSnapshot[] {
  return registration.occurrences
    .filter((occurrence) => occurrence.triggerKind === 'Elapsed')
    .map((occurrence) => ({
      occurrenceKey: occurrence.occurrenceKey,
      sourceRevision: occurrence.sourceRevision,
      resolutionState: occurrence.resolutionState,
      resolvedAt: occurrence.resolvedAt,
    }));
}

/**
 * Deterministic local durable Routine coordinator.
 *
 * It reuses the exact Scheduler calculators (durable Elapsed + recurrence
 * engine WallClock) but materializes on the device. It is intentionally not a
 * second Scheduler: no lease, projection or ScheduledInvocation is written.
 *
 * Recovery contract: startup and wake always re-evaluate from persisted
 * occurrence facts. Elapsed keeps at most one unfinished item; WallClock only
 * takes the most recent missed instant. A snooze keeps the same business
 * occurrence and re-presents it once the override elapses.
 */
export function createDurableLocalRoutineRuntime(
  options: CreateDurableLocalRoutineRuntimeOptions,
): DurableLocalRoutineRuntime {
  const now = options.now ?? Date.now;
  const engine = options.recurrenceEngine ?? createRecurrenceEngine();
  const compensationIntervalMs = options.compensationIntervalMs ?? 30_000;
  if (!Number.isFinite(compensationIntervalMs) || compensationIntervalMs <= 0) {
    throw new TypeError('compensationIntervalMs must be a positive finite number');
  }
  const setIntervalFn = options.setInterval ?? globalThis.setInterval;
  const clearIntervalFn = options.clearInterval ?? globalThis.clearInterval;

  const registrations = new Map<string, DurableLocalRoutineRegistration>();
  const wallClockScans = new Map<string, WallClockScan>();
  const emittedPresentationKeys = new Set<string>();
  let started = false;
  let timer: ReturnType<typeof globalThis.setInterval> | null = null;
  let tail: Promise<void> = Promise.resolve();

  const laneKey = (identityId: string, routineId: string): string =>
    `${identityId}\u0000${routineId}`;
  const presentationKey = (event: DurableLocalOccurrenceDue): string =>
    event.notificationOccurrenceKey ?? event.occurrenceKey;

  const snoozeDue = (
    registration: DurableLocalRoutineRegistration,
    occurrence: DurableLocalOccurrenceSnapshot,
    at: number,
  ): DurableLocalOccurrenceDue | null => {
    const override = registration.gates.temporaryOverride ?? null;
    const snoozeUntil = override?.snoozeUntil ?? null;
    if (snoozeUntil == null) return null;
    const snoozeAt = Number(snoozeUntil);
    if (at < snoozeAt) return null;
    return {
      identityId: registration.identityId,
      routineId: registration.routineId,
      routineName: registration.routineName,
      routineDescription: registration.routineDescription,
      occurrenceKey: occurrence.occurrenceKey,
      triggerKind: occurrence.triggerKind,
      scheduledFor: snoozeAt,
      dueAt: snoozeAt,
      sourceRevision: occurrence.sourceRevision,
      notificationOccurrenceKey: `${occurrence.occurrenceKey}:snooze:${snoozeAt}`,
    };
  };

  const latestWallClockDue = (
    registration: DurableLocalRoutineRegistration,
    at: number,
  ): DurableLocalOccurrenceDue | null => {
    const trigger = registration.trigger;
    if (trigger.type !== 'WallClock') return null;
    const activatedAt = registration.activatedAt;
    if (activatedAt == null || !Number.isFinite(activatedAt)) return null;
    const key = laneKey(registration.identityId, registration.routineId);
    const cursor = wallClockScans.get(key);
    const from =
      cursor?.scheduleRevision === registration.scheduleRevision ? cursor.from : activatedAt;
    const candidates = wallClockOccurrencesBetween(engine, trigger, {
      from: asInstant(from),
      to: asInstant(Math.max(at, from)),
      inclusive: true,
    });
    wallClockScans.set(key, {
      scheduleRevision: registration.scheduleRevision,
      from: Math.max(at, from),
    });
    const latest = candidates[candidates.length - 1];
    if (latest == null) return null;
    if (isBlockedByOverride(registration.gates.temporaryOverride ?? null, Number(latest)))
      return null;
    const occurrenceKey = buildRoutineOccurrenceKey(registration.routineId, latest);
    if (registration.occurrences.some((occurrence) => occurrence.occurrenceKey === occurrenceKey)) {
      return null;
    }
    return {
      identityId: registration.identityId,
      routineId: registration.routineId,
      routineName: registration.routineName,
      routineDescription: registration.routineDescription,
      occurrenceKey,
      triggerKind: 'WallClock',
      scheduledFor: Number(latest),
      dueAt: Number(latest),
      sourceRevision: registration.sourceRevision,
    };
  };

  const elapsedDue = (
    registration: DurableLocalRoutineRegistration,
    at: number,
  ): DurableLocalOccurrenceDue | null => {
    const trigger = registration.trigger;
    if (trigger.type !== 'Elapsed') return null;
    const plan = computeDurableElapsedNextOccurrence({
      scheduleRevision: registration.scheduleRevision,
      routineId: registration.routineId,
      trigger,
      activatedAt: registration.activatedAt,
      occurrences: elapsedSnapshot(registration),
      temporaryOverride: registration.gates.temporaryOverride ?? null,
    });
    if (!plan || Number(plan.runAt) > at) return null;
    return {
      identityId: registration.identityId,
      routineId: registration.routineId,
      routineName: registration.routineName,
      routineDescription: registration.routineDescription,
      occurrenceKey: plan.occurrenceKey,
      triggerKind: 'Elapsed',
      scheduledFor: Number(plan.runAt),
      dueAt: Number(plan.dueAt),
      sourceRevision: registration.sourceRevision,
    };
  };

  const collectDue = (at: number): DurableLocalOccurrenceDue[] => {
    const due: DurableLocalOccurrenceDue[] = [];
    for (const registration of registrations.values()) {
      const atInstant = asInstant(at);
      if (!eligible(registration.gates, atInstant)) continue;
      const open = openOccurrence(registration);
      const candidate = open
        ? snoozeDue(registration, open, at)
        : (elapsedDue(registration, at) ?? latestWallClockDue(registration, at));
      if (candidate == null) continue;
      const key = presentationKey(candidate);
      if (emittedPresentationKeys.has(key)) continue;
      emittedPresentationKeys.add(key);
      due.push(candidate);
    }
    return due;
  };

  const run = (at: number): Promise<void> => {
    const work = async (): Promise<void> => {
      for (const event of collectDue(at)) {
        try {
          await options.onOccurrenceDue(event);
        } catch (error) {
          // A transient persistence failure must not wedge the lane: drop the
          // presentation marker so the next sweep retries the same occurrence.
          emittedPresentationKeys.delete(presentationKey(event));
          throw error;
        }
      }
    };
    const next = tail.then(work);
    // Keep the serial queue alive after a failed sweep; the caller still sees
    // the failure through the promise returned by advance().
    tail = next.catch(() => {});
    return next;
  };

  return {
    get isStarted() {
      return started;
    },
    replaceRegistrations(next) {
      const owned = new Map<string, DurableLocalRoutineRegistration>();
      for (const registration of next) {
        if (!registration.identityId.trim() || !registration.routineId.trim()) {
          throw new TypeError('Durable local registration ownership fields must not be empty');
        }
        owned.set(laneKey(registration.identityId, registration.routineId), registration);
      }
      registrations.clear();
      for (const [key, registration] of owned) {
        registrations.set(key, registration);
        const scan = wallClockScans.get(key);
        if (scan && scan.scheduleRevision !== registration.scheduleRevision)
          wallClockScans.delete(key);
      }
    },
    advance(at) {
      return run(Number(at ?? now()));
    },
    wake(at) {
      return run(Number(at ?? now()));
    },
    async start() {
      if (started) return;
      started = true;
      await run(now()).catch(() => {});
      timer = setIntervalFn(() => {
        void run(now()).catch(() => {});
      }, compensationIntervalMs);
      timer.unref?.();
    },
    stop() {
      if (!started) return;
      started = false;
      if (timer) clearIntervalFn(timer);
      timer = null;
    },
  };
}
