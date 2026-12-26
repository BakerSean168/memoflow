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
  computeElapsedPresentationSlot,
  selectCurrentElapsedOpenOccurrence,
  type DurableElapsedOccurrenceSnapshot,
} from '../../domain/routine/durable-elapsed';
import { buildRoutineOccurrenceKey } from '../../domain/routine/next-eligible-occurrence';
import {
  temporaryOverrideAllowsExecution,
  nextWallClockOccurrence,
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

/**
 * Non-Routine Owner contribution to the existing per-profile durable sweep.
 * The contribution persists its own plans; it never registers a fake Routine.
 */
export interface DurableLocalSweepParticipant {
  sweep(at: number): Promise<number | null>;
  subscribe?(wake: () => void): () => void;
}

/**
 * Observable record for a scan that could not evaluate one definition or the
 * sweep itself. A registration-scoped failure skips only that lane; the rest
 * of the batch keeps running.
 */
export interface DurableLocalRoutineScanFailure {
  readonly phase: 'registration' | 'sweep';
  readonly identityId: string | null;
  readonly routineId: string | null;
  readonly error: unknown;
}

export interface CreateDurableLocalRoutineRuntimeOptions {
  /** Reload persisted truth before startup, wake and compensation sweeps. */
  readonly loadRegistrations?: () => Promise<readonly DurableLocalRoutineRegistration[]>;
  /** Serial materializer: ensure the business occurrence and its requested intent atomically. */
  readonly onOccurrenceDue: (event: DurableLocalOccurrenceDue) => void | Promise<void>;
  /** Host sink for per-definition and whole-sweep failures. Defaults to console.error. */
  readonly onScanFailure?: (failure: DurableLocalRoutineScanFailure) => void;
  readonly recurrenceEngine?: RecurrenceEnginePort;
  /** Optional background presentation plan. Does not materialize future occurrences. */
  readonly onUpcomingRoutines?: (items: readonly { routineId: string; at: number }[]) => void;
  readonly sweepParticipants?: readonly DurableLocalSweepParticipant[];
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
  /** Stop admitting timer work synchronously and settle already queued sweeps. */
  stop(): Promise<void>;
}

interface WallClockScan {
  scheduleRevision: string;
  from: number;
}

interface DeferredOpenOccurrence {
  readonly laneKey: string;
  readonly occurrenceKey: string;
  readonly triggerKind: 'WallClock' | 'Elapsed';
  readonly dueAt: number;
  readonly sourceRevision: string | null;
}

function isBlockedByOverride(
  override: RoutineTemporaryOverride | null,
  at: number,
  occurrenceKey?: string,
): boolean {
  if (!override) return false;
  if (at >= Number(override.expiresAt)) return false;
  if (override.snoozeUntil != null && at < Number(override.snoozeUntil)) {
    // A bound snooze delays only its own occurrence; an unbound snooze is a
    // routine-wide pause.
    if (override.snoozeOccurrence == null) return true;
    if (occurrenceKey === override.snoozeOccurrence.occurrenceKey) return true;
  }
  if (override.suppressUntil != null && at < Number(override.suppressUntil)) return true;
  return false;
}

/**
 * Override as seen by lane-wide gates and next-generation planning: a bound
 * snooze must not pause the routine or delay other occurrences.
 */
function laneOverride(
  override: RoutineTemporaryOverride | null | undefined,
): RoutineTemporaryOverride | null {
  if (!override) return null;
  if (override.snoozeOccurrence == null) return override;
  return { ...override, snoozeUntil: null, snoozeOccurrence: null };
}

function eligible(gates: DurableLocalGateState, at: Instant): boolean {
  return evaluateRoutineEligibility({
    globalEnabled: gates.globalEnabled,
    routineEnabled: gates.routineEnabled,
    profileEnabled: gates.profileEnabled,
    membershipEnabled: gates.membershipEnabled,
    temporaryOverrideAllowsExecution: temporaryOverrideAllowsExecution(
      laneOverride(gates.temporaryOverride),
      at,
    ),
  }).eligible;
}

function openOccurrence(
  registration: DurableLocalRoutineRegistration,
): DurableLocalOccurrenceSnapshot | null {
  if (registration.trigger.type === 'Elapsed') {
    return selectCurrentElapsedOpenOccurrence(registration.occurrences, {
      routineId: registration.routineId,
      scheduleRevision: registration.scheduleRevision,
    });
  }
  return (
    registration.occurrences.find(
      (occurrence) =>
        occurrence.resolutionState === 'Open' &&
        occurrence.triggerKind === registration.trigger.type,
    ) ?? null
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
 * occurrence and re-presents it once the override elapses. Unfinished Elapsed
 * items re-present at their interval; missed slots collapse to the latest one.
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
  const reportScanFailure = (failure: DurableLocalRoutineScanFailure): void => {
    if (options.onScanFailure) {
      options.onScanFailure(failure);
      return;
    }
    console.error('[Routine] durable local scan failure', failure);
  };

  const registrations = new Map<string, DurableLocalRoutineRegistration>();
  const wallClockScans = new Map<string, WallClockScan>();
  const emittedPresentationKeys = new Set<string>();
  const pendingPresentations = new Map<string, DurableLocalOccurrenceDue>();
  /**
   * Legacy occurrences that existed before this device took over and were not
   * yet due at cutover. The retired cloud lane persisted them but could never
   * deliver them, so they still owe one local reminder when they fall due.
   * Already-due WallClock facts remain silent; unfinished Elapsed facts are
   * recovered by deterministic presentation slots instead.
   */
  const deferredOpenOccurrences = new Map<string, DeferredOpenOccurrence>();
  let started = false;
  let timer: ReturnType<typeof globalThis.setInterval> | null = null;
  let tail: Promise<void> = Promise.resolve();
  let deadline: ReturnType<typeof globalThis.setTimeout> | undefined;
  let disposers: (() => void)[] = [];
  const participants = options.sweepParticipants ?? [];
  const arm = (dueAt: number | null) => {
    if (deadline) clearTimeout(deadline);
    deadline = undefined;
    if (started && dueAt !== null) {
      // The same serial sweep handles the earliest Owner deadline and the
      // existing compensation interval. Cap the timeout to the host timer range.
      deadline = setTimeout(
        () =>
          void run(now()).catch((error: unknown) =>
            reportScanFailure({
              phase: 'sweep',
              identityId: null,
              routineId: null,
              error,
            }),
          ),
        Math.max(1, Math.min(2_147_483_647, dueAt - now())),
      );
      deadline.unref?.();
    }
  };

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
    if (at < snoozeAt || snoozeAt <= occurrence.becameDueAt) return null;
    // Only the explicitly bound occurrence is re-presented. An unbound
    // snooze is a routine-wide pause and owns no occurrence, so it can never
    // transfer to a newer fact.
    if (override?.snoozeOccurrence?.occurrenceKey !== occurrence.occurrenceKey) return null;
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

  /**
   * One calculator for both first compensation and an already-Open occurrence.
   * The persisted business due time stays on dueAt; the slot actually presented
   * now is scheduledFor and owns the distinct Notification identity.
   */
  const elapsedPresentation = (
    occurrenceKey: string,
    becameDueAt: number,
    at: number,
    durationMs: number,
    temporaryOverride: RoutineTemporaryOverride | null | undefined,
  ): { currentAt: number; notificationOccurrenceKey: string } | null => {
    const slot = computeElapsedPresentationSlot({
      becameDueAt,
      durationMs,
      at,
      temporaryOverride,
    });
    if (slot.currentAt > at) return null;
    return {
      currentAt: slot.currentAt,
      notificationOccurrenceKey: slot.snoozed
        ? `${occurrenceKey}:snooze:${slot.currentAt}`
        : slot.currentAt > becameDueAt
          ? `${occurrenceKey}:retry:${slot.currentAt}`
          : occurrenceKey,
    };
  };

  const openDue = (
    registration: DurableLocalRoutineRegistration,
    occurrence: DurableLocalOccurrenceSnapshot,
    at: number,
  ): DurableLocalOccurrenceDue | null => {
    if (registration.trigger.type !== 'Elapsed' || occurrence.triggerKind !== 'Elapsed') {
      return snoozeDue(registration, occurrence, at);
    }
    const override = registration.gates.temporaryOverride ?? null;
    const presentation = elapsedPresentation(
      occurrence.occurrenceKey,
      occurrence.becameDueAt,
      at,
      registration.trigger.durationMs,
      // A snooze bound to another occurrence never transfers to this one.
      override?.snoozeOccurrence != null &&
        override.snoozeOccurrence.occurrenceKey !== occurrence.occurrenceKey
        ? laneOverride(override)
        : override,
    );
    if (!presentation) return null;
    return {
      identityId: registration.identityId,
      routineId: registration.routineId,
      routineName: registration.routineName,
      routineDescription: registration.routineDescription,
      occurrenceKey: occurrence.occurrenceKey,
      triggerKind: occurrence.triggerKind,
      scheduledFor: presentation.currentAt,
      dueAt: occurrence.becameDueAt,
      sourceRevision: occurrence.sourceRevision,
      ...(presentation.notificationOccurrenceKey !== occurrence.occurrenceKey
        ? { notificationOccurrenceKey: presentation.notificationOccurrenceKey }
        : {}),
    };
  };

  /**
   * Re-presentation of a bound snooze whose occurrence fact does not exist
   * yet (snoozed before its due time) — or whose fact is not Open. A bound
   * occurrence that was completed/dismissed meanwhile is never revived.
   */
  const boundSnoozeDue = (
    registration: DurableLocalRoutineRegistration,
    at: number,
  ): DurableLocalOccurrenceDue | null => {
    const override = registration.gates.temporaryOverride ?? null;
    const binding = override?.snoozeOccurrence ?? null;
    if (!override || !binding || override.snoozeUntil == null) return null;
    const snoozeAt = Number(override.snoozeUntil);
    if (at < snoozeAt) return null;
    const fact = registration.occurrences.find(
      (occurrence) => occurrence.occurrenceKey === binding.occurrenceKey,
    );
    if (fact) return null; // Open facts are re-presented by snoozeDue/openDue.
    return {
      identityId: registration.identityId,
      routineId: registration.routineId,
      routineName: registration.routineName,
      routineDescription: registration.routineDescription,
      occurrenceKey: binding.occurrenceKey,
      triggerKind: registration.trigger.type,
      scheduledFor: snoozeAt,
      dueAt: snoozeAt,
      sourceRevision: registration.sourceRevision,
      notificationOccurrenceKey: `${binding.occurrenceKey}:snooze:${snoozeAt}`,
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
    const advanceScan = () =>
      wallClockScans.set(key, {
        scheduleRevision: registration.scheduleRevision,
        from: Math.max(at, from),
      });
    const latest = candidates[candidates.length - 1];
    if (latest == null) {
      advanceScan();
      return null;
    }
    const occurrenceKey = buildRoutineOccurrenceKey(registration.routineId, latest);
    if (registration.gates.temporaryOverride?.snoozeOccurrence?.occurrenceKey === occurrenceKey) {
      // The bound snooze owns this occurrence: it is presented at snoozeUntil
      // by the snooze path, never at its original instant.
      advanceScan();
      return null;
    }
    if (
      isBlockedByOverride(
        registration.gates.temporaryOverride ?? null,
        Number(latest),
        occurrenceKey,
      )
    ) {
      advanceScan();
      return null;
    }
    if (
      registration.occurrences.some((occurrence) => occurrence.occurrenceKey === occurrenceKey) ||
      emittedPresentationKeys.has(occurrenceKey)
    ) {
      advanceScan();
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
      temporaryOverride: laneOverride(registration.gates.temporaryOverride),
    });
    if (!plan || Number(plan.runAt) > at) return null;
    const override = registration.gates.temporaryOverride ?? null;
    // A snooze bound to this planned occurrence is re-presented by
    // boundSnoozeDue; never emit it here as a fresh due as well.
    if (override?.snoozeOccurrence?.occurrenceKey === plan.occurrenceKey) {
      return null;
    }
    const presentation = elapsedPresentation(
      plan.occurrenceKey,
      Number(plan.dueAt),
      at,
      trigger.durationMs,
      // A snooze bound to another occurrence never transfers to this one.
      override?.snoozeOccurrence != null ? laneOverride(override) : override,
    );
    if (!presentation) return null;
    return {
      identityId: registration.identityId,
      routineId: registration.routineId,
      routineName: registration.routineName,
      routineDescription: registration.routineDescription,
      occurrenceKey: plan.occurrenceKey,
      triggerKind: 'Elapsed',
      scheduledFor: presentation.currentAt,
      dueAt: Number(plan.dueAt),
      sourceRevision: registration.sourceRevision,
      ...(presentation.notificationOccurrenceKey !== plan.occurrenceKey
        ? { notificationOccurrenceKey: presentation.notificationOccurrenceKey }
        : {}),
    };
  };

  const earliestDeferredDue = (
    registration: DurableLocalRoutineRegistration,
    at: number,
  ): DeferredOpenOccurrence | null => {
    const lane = laneKey(registration.identityId, registration.routineId);
    let earliest: DeferredOpenOccurrence | null = null;
    for (const entry of deferredOpenOccurrences.values()) {
      if (
        entry.laneKey !== lane ||
        entry.dueAt > at ||
        emittedPresentationKeys.has(entry.occurrenceKey)
      )
        continue;
      if (!earliest || entry.dueAt < earliest.dueAt) earliest = entry;
    }
    return earliest;
  };

  /**
   * Candidate calculation for one registration. A malformed persisted trigger
   * or an engine rejection is contained here so the rest of the batch is
   * unaffected.
   */
  const registrationDue = (
    registration: DurableLocalRoutineRegistration,
    at: number,
  ): DurableLocalOccurrenceDue[] => {
    const due: DurableLocalOccurrenceDue[] = [];
    if (!eligible(registration.gates, asInstant(at))) return due;
    const pending = [...pendingPresentations.values()].filter(
      (event) =>
        laneKey(event.identityId, event.routineId) ===
        laneKey(registration.identityId, registration.routineId),
    );
    if (pending.length > 0) {
      due.push(...pending);
      return due;
    }
    const deferred = earliestDeferredDue(registration, at);
    if (deferred) {
      if (registration.trigger.type === 'Elapsed' && deferred.triggerKind === 'Elapsed') {
        const presentation = elapsedPresentation(
          deferred.occurrenceKey,
          deferred.dueAt,
          at,
          registration.trigger.durationMs,
          registration.gates.temporaryOverride,
        );
        if (!presentation) return due;
        due.push({
          identityId: registration.identityId,
          routineId: registration.routineId,
          routineName: registration.routineName,
          routineDescription: registration.routineDescription,
          occurrenceKey: deferred.occurrenceKey,
          triggerKind: deferred.triggerKind,
          scheduledFor: presentation.currentAt,
          dueAt: deferred.dueAt,
          sourceRevision: deferred.sourceRevision,
          ...(presentation.notificationOccurrenceKey !== deferred.occurrenceKey
            ? { notificationOccurrenceKey: presentation.notificationOccurrenceKey }
            : {}),
        });
        return due;
      }
      due.push({
        identityId: registration.identityId,
        routineId: registration.routineId,
        routineName: registration.routineName,
        routineDescription: registration.routineDescription,
        occurrenceKey: deferred.occurrenceKey,
        triggerKind: deferred.triggerKind,
        scheduledFor: deferred.dueAt,
        dueAt: deferred.dueAt,
        sourceRevision: deferred.sourceRevision,
      });
      return due;
    }
    const open = openOccurrence(registration);
    const candidates =
      registration.trigger.type === 'WallClock'
        ? [
            latestWallClockDue(registration, at),
            boundSnoozeDue(registration, at),
            ...registration.occurrences
              .filter(
                (occurrence) =>
                  occurrence.triggerKind === 'WallClock' && occurrence.resolutionState === 'Open',
              )
              .map((occurrence) => snoozeDue(registration, occurrence, at)),
          ]
        : [
            boundSnoozeDue(registration, at),
            open ? openDue(registration, open, at) : elapsedDue(registration, at),
          ];
    for (const candidate of candidates) {
      if (candidate == null) continue;
      const key = presentationKey(candidate);
      if (emittedPresentationKeys.has(key)) continue;
      due.push(candidate);
    }
    return due;
  };

  const collectDue = (at: number): DurableLocalOccurrenceDue[] => {
    const due: DurableLocalOccurrenceDue[] = [];
    for (const registration of registrations.values()) {
      try {
        due.push(...registrationDue(registration, at));
      } catch (error) {
        reportScanFailure({
          phase: 'registration',
          identityId: registration.identityId,
          routineId: registration.routineId,
          error,
        });
      }
    }
    return due;
  };

  /**
   * Earliest future Routine deadline. Routine lanes used to wake only on the
   * compensation interval, so an Elapsed reminder could appear up to one full
   * interval late and a re-presentation slot could reset the renderer timer.
   * Arm the exact deadline instead; the compensation timer stays as recovery.
   */
  const nextRoutineDueAt = (at: number): number | null => {
    let next: number | null = null;
    const upcoming = new Map<string, number>();
    let currentId = '';
    const consider = (candidate: number | null | undefined): void => {
      if (candidate == null || !Number.isFinite(candidate) || candidate <= at) return;
      if (options.onUpcomingRoutines && candidate < (upcoming.get(currentId) ?? Infinity)) {
        upcoming.set(currentId, candidate);
      }
      if (next === null || candidate < next) next = candidate;
    };
    for (const registration of registrations.values()) {
      try {
        if (!eligible(registration.gates, asInstant(at))) continue;
        currentId = registration.routineId;
        const lane = laneKey(registration.identityId, registration.routineId);
        for (const entry of deferredOpenOccurrences.values()) {
          if (entry.laneKey === lane && !emittedPresentationKeys.has(entry.occurrenceKey)) {
            consider(entry.dueAt);
          }
        }
        const boundSnoozeUntil =
          registration.gates.temporaryOverride?.snoozeOccurrence != null
            ? registration.gates.temporaryOverride.snoozeUntil
            : null;
        if (boundSnoozeUntil != null) consider(Number(boundSnoozeUntil));
        const open = openOccurrence(registration);
        if (open) {
          if (registration.trigger.type === 'Elapsed' && open.triggerKind === 'Elapsed') {
            consider(
              computeElapsedPresentationSlot({
                becameDueAt: open.becameDueAt,
                durationMs: registration.trigger.durationMs,
                at,
                temporaryOverride: registration.gates.temporaryOverride,
              }).nextAt,
            );
          } else {
            const snoozeUntil = registration.gates.temporaryOverride?.snoozeUntil;
            if (snoozeUntil != null) consider(Number(snoozeUntil));
          }
          continue;
        }
        if (registration.trigger.type === 'WallClock') {
          if (options.onUpcomingRoutines && registration.activatedAt != null) {
            const from = Math.max(at + 1, registration.activatedAt);
            const time = nextWallClockOccurrence(
              engine,
              registration.trigger,
              asInstant(from),
              true,
            );
            if (time != null) {
              const key = buildRoutineOccurrenceKey(currentId, time);
              if (
                !registration.occurrences.some((item) => item.occurrenceKey === key) &&
                registration.gates.temporaryOverride?.snoozeOccurrence?.occurrenceKey !== key &&
                !isBlockedByOverride(
                  registration.gates.temporaryOverride ?? null,
                  Number(time),
                  key,
                )
              ) {
                consider(Number(time));
              }
            }
          }
          continue;
        }
        const plan = computeDurableElapsedNextOccurrence({
          scheduleRevision: registration.scheduleRevision,
          routineId: registration.routineId,
          trigger: registration.trigger,
          activatedAt: registration.activatedAt,
          occurrences: elapsedSnapshot(registration),
          temporaryOverride: laneOverride(registration.gates.temporaryOverride),
        });
        consider(plan ? Number(plan.runAt) : null);
      } catch (error) {
        reportScanFailure({
          phase: 'registration',
          identityId: registration.identityId,
          routineId: registration.routineId,
          error,
        });
      }
    }
    options.onUpcomingRoutines?.([...upcoming].map(([routineId, at]) => ({ routineId, at })));
    return next;
  };

  const run = (at: number): Promise<void> => {
    const work = async (): Promise<void> => {
      if (options.loadRegistrations)
        runtime.replaceRegistrations(await options.loadRegistrations());
      const due = collectDue(at);
      const errors: unknown[] = [];
      for (const event of due) {
        try {
          await options.onOccurrenceDue(event);
          emittedPresentationKeys.add(presentationKey(event));
          pendingPresentations.delete(presentationKey(event));
          deferredOpenOccurrences.delete(event.occurrenceKey);
          if (event.triggerKind === 'WallClock' && !event.notificationOccurrenceKey) {
            const lane = laneKey(event.identityId, event.routineId);
            const registration = registrations.get(lane);
            if (registration)
              wallClockScans.set(lane, {
                scheduleRevision: registration.scheduleRevision,
                from: event.scheduledFor,
              });
          }
        } catch (error) {
          // Preserve the exact presentation even if the next scan is in a new cycle.
          pendingPresentations.set(presentationKey(event), event);
          errors.push(error);
        }
      }
      // A committed occurrence is not in the in-memory registration yet, so
      // reload before deriving the next deadline; otherwise the just-fired
      // occurrence hides its own retry slot until the compensation sweep.
      if (due.length > 0 && options.loadRegistrations) {
        runtime.replaceRegistrations(await options.loadRegistrations());
      }
      let nextDeadline = nextRoutineDueAt(at);
      for (const participant of participants) {
        const candidate = await participant.sweep(at);
        if (candidate !== null && (nextDeadline === null || candidate < nextDeadline)) {
          nextDeadline = candidate;
        }
      }
      arm(nextDeadline);
      if (errors.length === 1) throw errors[0];
      if (errors.length > 1)
        throw Object.assign(new Error('Routine presentations failed'), { cause: errors });
    };
    const next = tail.then(work);
    // Keep the serial queue alive after a failed sweep; the caller still sees
    // the failure through the promise returned by advance().
    tail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  const runtime: DurableLocalRoutineRuntime = {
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
      for (const [key, event] of pendingPresentations) {
        const lane = laneKey(event.identityId, event.routineId);
        if (owned.get(lane)?.scheduleRevision !== registrations.get(lane)?.scheduleRevision) {
          pendingPresentations.delete(key);
        }
      }
      registrations.clear();
      for (const [key, registration] of owned) {
        registrations.set(key, registration);
        const scan = wallClockScans.get(key);
        if (scan && scan.scheduleRevision !== registration.scheduleRevision)
          wallClockScans.delete(key);
      }

      // Classify legacy not-yet-due Open facts. A future fact still owes its
      // local reminder. Elapsed also recovers already-due facts in openDue.
      // Refreshes re-run this so a
      // late sync arrival is classified too, while presented keys are skipped.
      const nowMs = now();
      for (const [occurrenceKey, deferred] of deferredOpenOccurrences) {
        const registration = owned.get(deferred.laneKey);
        const stillOpen = registration?.occurrences.some(
          (occurrence) =>
            occurrence.occurrenceKey === occurrenceKey && occurrence.resolutionState === 'Open',
        );
        if (!stillOpen || emittedPresentationKeys.has(occurrenceKey)) {
          deferredOpenOccurrences.delete(occurrenceKey);
        }
      }
      for (const [key, registration] of owned) {
        for (const occurrence of registration.occurrences) {
          if (occurrence.resolutionState !== 'Open' || occurrence.becameDueAt <= nowMs) continue;
          if (deferredOpenOccurrences.has(occurrence.occurrenceKey)) continue;
          if (emittedPresentationKeys.has(occurrence.occurrenceKey)) continue;
          deferredOpenOccurrences.set(occurrence.occurrenceKey, {
            laneKey: key,
            occurrenceKey: occurrence.occurrenceKey,
            triggerKind: occurrence.triggerKind,
            dueAt: occurrence.becameDueAt,
            sourceRevision: occurrence.sourceRevision,
          });
        }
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
      disposers = participants.flatMap((participant) => {
        const dispose = participant.subscribe?.(() => {
          if (started)
            void run(now()).catch((error: unknown) =>
              reportScanFailure({
                phase: 'sweep',
                identityId: null,
                routineId: null,
                error,
              }),
            );
        });
        return dispose ? [dispose] : [];
      });
      await run(now()).catch((error: unknown) =>
        reportScanFailure({
          phase: 'sweep',
          identityId: null,
          routineId: null,
          error,
        }),
      );
      if (!started) return;
      timer = setIntervalFn(() => {
        void run(now()).catch((error: unknown) =>
          reportScanFailure({
            phase: 'sweep',
            identityId: null,
            routineId: null,
            error,
          }),
        );
      }, compensationIntervalMs);
      timer.unref?.();
    },
    stop() {
      if (!started) return tail;
      started = false;
      disposers.forEach((dispose) => dispose());
      disposers = [];
      arm(null);
      if (timer) clearIntervalFn(timer);
      timer = null;
      return tail;
    },
  };
  return runtime;
}
