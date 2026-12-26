import type { IElectronDatabase } from '@memoflow/desktop-contracts';
import { createGoalLocalReminderPowerSync } from '@memoflow/goal/mobile';
import type {
  DesktopLocalNotificationPort,
  NotificationRequestedWriterPort,
} from '@memoflow/notification-contracts';
import {
  createMobileReminderNotificationPort,
  type MobileReminderNotificationScope,
} from '@memoflow/notification/mobile';
import { buildIdempotencyKeyString } from '@memoflow/reliable-messaging-contracts';
import {
  createDurableLocalRoutineRuntime,
  createInMemoryRoutineRuntimeContextStore,
  createRoutineLocalOccurrenceMaterializer,
  loadPowerSyncDurableLocalRoutineRegistrations,
  type DurableLocalRoutineScanFailure,
  type DurableLocalSweepParticipant,
  type RoutineRuntimeContextStore,
} from '@memoflow/routine/mobile';
import { createTaskLocalReminderPowerSync } from '@memoflow/task/mobile';
import type { RecurrenceEnginePort, UserTimeContextPort } from '@memoflow/time';
import { ROUTINE_WATCH_TABLES } from './compose-routine';
import {
  composeMobileReminderAllowance,
  createMobileLocalReminderConsumption,
  createMobileReminderOwnershipPolicy,
  createRoutineReminderValidityChecker,
  type MobileReminderOwnershipPolicy,
} from './reminder-ownership';

class ScanAbortedError extends Error {
  constructor() {
    super('Local reminder scan aborted');
    this.name = 'ScanAbortedError';
  }
}

function isAbortOnlyFailure(error: unknown): boolean {
  if (error instanceof ScanAbortedError) return true;
  if (error instanceof Error) {
    const cause = (error as { cause?: unknown }).cause;
    if (Array.isArray(cause)) {
      return cause.length > 0 && cause.every((item) => item instanceof ScanAbortedError);
    }
  }
  return false;
}

export interface ComposeLocalRemindersOptions {
  readonly db: IElectronDatabase;
  readonly getIdentityId: () => string;
  readonly notificationRequestedWriter: NotificationRequestedWriterPort;
  /** Reuse the context store created by `composeRoutine`. */
  readonly runtimeContextStore?: RoutineRuntimeContextStore;
  /** Optional change feed from `composeRoutine` to avoid duplicate table watches. */
  readonly onUpcomingRoutines?: (items: readonly { routineId: string; at: number }[]) => void;
  readonly subscribeRoutineChanges?: (listener: () => void) => () => void;
  /** Non-Routine owners sharing the single foreground sweep. */
  readonly participants?: readonly DurableLocalSweepParticipant[];
  /**
   * Device-local ownership scope & policy (#1689 F5-c).
   * Defaults to device-local ownership scoped to `(profile, initialIdentity)`.
   */
  readonly profile?: string;
  readonly isGuest?: boolean;
  readonly ownershipPolicy?: MobileReminderOwnershipPolicy;
  readonly notificationScope?: MobileReminderNotificationScope;
  readonly notificationPort?: DesktopLocalNotificationPort;
  readonly taskAllowsNotification?: (
    identityId: string,
    idempotencyKey: string,
  ) => Promise<boolean>;
  readonly goalAllowsNotification?: (
    identityId: string,
    idempotencyKey: string,
  ) => Promise<boolean>;
  /** Foreground activity state; defaults to active while started. */
  readonly isActive?: () => boolean;
  /**
   * Optional ownership gate layered on top of the device-local ownership policy.
   */
  readonly isOwned?: () => boolean;
  readonly now?: () => number;
  readonly recurrenceEngine?: RecurrenceEnginePort;
  readonly compensationIntervalMs?: number;
  readonly setInterval?: typeof globalThis.setInterval;
  readonly clearInterval?: typeof globalThis.clearInterval;
  readonly onScanFailure?: (failure: DurableLocalRoutineScanFailure) => void;
}

export interface LocalRemindersRuntime {
  readonly isStarted: boolean;
  readonly ownershipPolicy: MobileReminderOwnershipPolicy;
  readonly notificationPort: DesktopLocalNotificationPort;
  allowsNotification(identityId: string, idempotencyKey: string): Promise<boolean>;
  start(): Promise<void>;
  wake(at?: number): Promise<void>;
  stop(): Promise<void>;
  dispose(): Promise<void>;
}

/**
 * Foreground-only local reminder scanner for mobile.
 *
 * Reuses Routine's durable local runtime and atomic occurrence materializer
 * without adding background keep-alive or killed-process wakeups.
 */
export function composeLocalReminders(
  options: ComposeLocalRemindersOptions,
): LocalRemindersRuntime {
  const runtimeContextStore =
    options.runtimeContextStore ?? createInMemoryRoutineRuntimeContextStore();
  const isActive = options.isActive ?? (() => true);
  const isOwned = options.isOwned ?? (() => true);
  const ownershipPolicy =
    options.ownershipPolicy ??
    createMobileReminderOwnershipPolicy({
      identityId: options.getIdentityId().trim(),
      profile: options.profile,
      isGuest: options.isGuest,
      getCurrentIdentityId: options.getIdentityId,
      now: options.now,
    });
  const notificationPort =
    options.notificationPort ??
    createMobileReminderNotificationPort(options.db, {
      scope: options.notificationScope ?? 'shared',
      requestedWriter: options.notificationRequestedWriter,
    });
  const routineAllowsNotification = createRoutineReminderValidityChecker({
    db: options.db,
    ownershipPolicy,
    runtimeContextStore,
    now: options.now,
  });
  const allowsNotification = composeMobileReminderAllowance({
    ownershipPolicy,
    taskAllowsNotification: options.taskAllowsNotification,
    goalAllowsNotification: options.goalAllowsNotification,
    routineAllowsNotification,
  });
  const reportScanFailure = (failure: DurableLocalRoutineScanFailure): void => {
    if (isAbortOnlyFailure(failure.error)) return;
    if (options.onScanFailure) {
      options.onScanFailure(failure);
      return;
    }
    console.warn('[mobile-local-reminders] scan failed', failure);
  };

  let started = false;
  let attached = false;
  let disposed = false;
  let sessionAbort: AbortController | null = null;
  let unsubscribeChanges: (() => void) | null = null;
  let inFlightStart: Promise<void> | null = null;
  let inFlightStop: Promise<void> | null = null;
  let sessionGeneration = 0;

  const readIdentity = (): string => {
    if (disposed) return '';
    const current = options.getIdentityId().trim();
    if (!current) return '';
    if (ownershipPolicy.identityId && current !== ownershipPolicy.identityId) {
      ownershipPolicy.close();
      return '';
    }
    return current;
  };
  const canAdmit = (): boolean => {
    if (disposed || !started || !isActive() || !isOwned()) return false;
    const current = readIdentity();
    return Boolean(current) && ownershipPolicy.isOwned(current);
  };
  const isSessionCurrent = (generation: number, signal: AbortSignal): boolean =>
    !disposed && started && generation === sessionGeneration && !signal.aborted;

  const materializer = createRoutineLocalOccurrenceMaterializer({
    db: options.db,
    notificationRequestedWriter: notificationPort,
  });

  const wrappedParticipants: DurableLocalSweepParticipant[] = (options.participants ?? []).map(
    (participant) => ({
      async sweep(at) {
        if (!canAdmit()) return null;
        try {
          return await participant.sweep(at);
        } catch (error) {
          reportScanFailure({
            phase: 'sweep',
            identityId: readIdentity() || null,
            routineId: null,
            error,
          });
          return null;
        }
      },
      ...(participant.subscribe
        ? {
            subscribe: (wakeRuntime: () => void) =>
              participant.subscribe!(() => {
                if (canAdmit()) wakeRuntime();
              }),
          }
        : {}),
    }),
  );

  const durableLocalRuntime = createDurableLocalRoutineRuntime({
    now: options.now,
    recurrenceEngine: options.recurrenceEngine,
    compensationIntervalMs: options.compensationIntervalMs,
    setInterval: options.setInterval,
    clearInterval: options.clearInterval,
    onScanFailure: reportScanFailure,
    onUpcomingRoutines: options.onUpcomingRoutines,
    sweepParticipants: wrappedParticipants,
    loadRegistrations: async () => {
      if (!canAdmit()) return [];
      const identityId = readIdentity();
      if (!identityId) return [];
      return loadPowerSyncDurableLocalRoutineRegistrations(
        options.db,
        identityId,
        runtimeContextStore.get({ identityId }),
        {
          onDefinitionFailure: (failure) =>
            reportScanFailure({
              phase: 'registration',
              identityId: failure.identityId,
              routineId: failure.routineId,
              error: failure.error,
            }),
        },
      );
    },
    onOccurrenceDue: async (event) => {
      if (!canAdmit()) throw new ScanAbortedError();
      const identityId = readIdentity();
      if (!identityId || event.identityId !== identityId) throw new ScanAbortedError();
      await materializer.materialize({
        identityId: event.identityId,
        routineId: event.routineId,
        occurrenceKey: event.occurrenceKey,
        triggerKind: event.triggerKind,
        scheduledFor: event.scheduledFor,
        dueAt: event.dueAt,
        sourceRevision: event.sourceRevision,
        ...(event.notificationOccurrenceKey
          ? { notificationOccurrenceKey: event.notificationOccurrenceKey }
          : {}),
        routineName: event.routineName,
        routineDescription: event.routineDescription,
      });
    },
  });

  async function observe(
    frames: ReturnType<NonNullable<IElectronDatabase['watch']>>,
    signal: AbortSignal,
    generation: number,
  ): Promise<void> {
    let first = true;
    try {
      for await (const _frame of frames) {
        if (!isSessionCurrent(generation, signal)) break;
        if (!first && canAdmit()) void wake();
        first = false;
      }
    } catch (error) {
      if (isSessionCurrent(generation, signal)) {
        reportScanFailure({
          phase: 'sweep',
          identityId: readIdentity() || null,
          routineId: null,
          error,
        });
      }
    }
  }

  function attachListeners(signal: AbortSignal, generation: number): void {
    const triggerWake = (): void => {
      if (isSessionCurrent(generation, signal) && canAdmit()) void wake();
    };
    if (options.subscribeRoutineChanges) {
      unsubscribeChanges = options.subscribeRoutineChanges(triggerWake);
      return;
    }
    if (!options.db.watch) return;
    for (const table of ROUTINE_WATCH_TABLES) {
      void observe(
        options.db.watch(`SELECT id, updated_at FROM ${table} ORDER BY id`, [], { signal }),
        signal,
        generation,
      );
    }
  }

  function shutdown(permanent: boolean): Promise<void> {
    if (permanent) {
      disposed = true;
      ownershipPolicy.close();
    }
    const alreadyStopped =
      !started && !attached && !sessionAbort && !unsubscribeChanges && !inFlightStart;
    if (alreadyStopped && inFlightStop) return inFlightStop;

    started = false;
    attached = false;
    sessionGeneration += 1;

    const abort = sessionAbort;
    sessionAbort = null;
    abort?.abort();

    const unsubscribe = unsubscribeChanges;
    unsubscribeChanges = null;
    unsubscribe?.();

    const stopping = durableLocalRuntime.stop();
    const pendingStart = inFlightStart;
    inFlightStart = null;
    const settled = Promise.all([
      stopping,
      pendingStart ? pendingStart.catch(() => undefined) : Promise.resolve(),
    ]).then(() => undefined);
    inFlightStop = settled;
    return settled;
  }

  function start(): Promise<void> {
    if (disposed) return inFlightStop ?? Promise.resolve();
    started = true;
    if (attached) return inFlightStart ?? Promise.resolve();
    if (!canAdmit()) return Promise.resolve();

    attached = true;
    const generation = ++sessionGeneration;
    const abort = new AbortController();
    sessionAbort = abort;
    try {
      attachListeners(abort.signal, generation);
    } catch (error) {
      return shutdown(false).then(() => {
        throw error;
      });
    }
    const startPromise = durableLocalRuntime.start().finally(() => {
      if (inFlightStart === startPromise) inFlightStart = null;
    });
    inFlightStart = startPromise;
    return startPromise;
  }

  function wake(at?: number): Promise<void> {
    if (disposed || !started || !canAdmit()) return Promise.resolve();
    if (!attached) {
      return start().then(() => {
        if (at !== undefined && canAdmit()) return wake(at);
        return undefined;
      });
    }
    return durableLocalRuntime.wake(at).catch((error: unknown) => {
      if (isAbortOnlyFailure(error)) return;
      reportScanFailure({
        phase: 'sweep',
        identityId: readIdentity() || null,
        routineId: null,
        error,
      });
    });
  }

  return {
    get isStarted() {
      return durableLocalRuntime.isStarted;
    },
    ownershipPolicy,
    notificationPort,
    allowsNotification,
    start,
    wake,
    stop() {
      if (disposed) return inFlightStop ?? Promise.resolve();
      return shutdown(false);
    },
    dispose() {
      return shutdown(true);
    },
  };
}

export interface ComposeMobileLocalRemindersOptions {
  readonly db: IElectronDatabase;
  readonly identityAtBoot: string;
  readonly getIdentityId: () => string;
  readonly getCurrentIdentityId: () => string;
  readonly profile?: string;
  readonly isGuest: boolean;
  readonly userTimeContextPort: UserTimeContextPort;
  readonly notificationRequestedWriter: NotificationRequestedWriterPort;
  readonly runtimeContextStore?: RoutineRuntimeContextStore;
  readonly onUpcomingRoutines?: (items: readonly { routineId: string; at: number }[]) => void;
  readonly subscribeRoutineChanges?: (listener: () => void) => () => void;
  readonly isActive: () => boolean;
  readonly isOwnershipClosed: () => boolean;
  readonly onWithdrawn: () => void;
  readonly now?: () => number;
}

/**
 * Composes Task, Goal, and Routine local reminders for the mobile offline
 * runtime inside one lazy-loaded module so `runtime.ts` keeps its workspace
 * package imports static-safe for Nx module-boundary checks.
 */
export function composeMobileLocalReminders(
  options: ComposeMobileLocalRemindersOptions,
): LocalRemindersRuntime {
  const notificationScope = 'shared' as const;
  const ownershipPolicy = createMobileReminderOwnershipPolicy({
    identityId: options.identityAtBoot,
    profile: options.profile,
    isGuest: options.isGuest,
    getCurrentIdentityId: options.getCurrentIdentityId,
    now: options.now,
  });
  const notificationPort = createMobileReminderNotificationPort(options.db, {
    scope: notificationScope,
    requestedWriter: options.notificationRequestedWriter,
  });
  const isParticipantOwned = () =>
    !options.isOwnershipClosed() && ownershipPolicy.isOwned(options.identityAtBoot);
  const taskParticipant = createTaskLocalReminderPowerSync(options.db, {
    identityId: options.identityAtBoot,
    userTimeContextPort: options.userTimeContextPort,
    notifications: notificationPort,
    isActive: isParticipantOwned,
    cutoverId: ownershipPolicy.cutoverIdFor('task'),
    readSyncedCutover: (tx) => ownershipPolicy.readCutover('task', tx),
    consumption: createMobileLocalReminderConsumption({
      ownershipPolicy,
      scope: notificationScope,
      notificationKey: (id) =>
        buildIdempotencyKeyString({
          identityId: options.identityAtBoot,
          source: 'task',
          occurrenceKey: id,
        }),
    }),
    onWithdrawn: options.onWithdrawn,
  });
  const goalParticipant = createGoalLocalReminderPowerSync(options.db, {
    identityId: options.identityAtBoot,
    userTimeContextPort: options.userTimeContextPort,
    notifications: notificationPort,
    isActive: isParticipantOwned,
    cutoverId: ownershipPolicy.cutoverIdFor('goal'),
    readSyncedCutover: (tx) => ownershipPolicy.readCutover('goal', tx),
    consumption: createMobileLocalReminderConsumption({
      ownershipPolicy,
      scope: notificationScope,
      notificationKey: (id) =>
        buildIdempotencyKeyString({
          identityId: options.identityAtBoot,
          source: 'goal-reminder',
          occurrenceKey: id,
        }),
    }),
    onWithdrawn: options.onWithdrawn,
  });
  return composeLocalReminders({
    db: options.db,
    getIdentityId: options.getIdentityId,
    notificationRequestedWriter: options.notificationRequestedWriter,
    runtimeContextStore: options.runtimeContextStore,
    subscribeRoutineChanges: options.subscribeRoutineChanges,
    onUpcomingRoutines: options.onUpcomingRoutines,
    participants: [taskParticipant, goalParticipant],
    profile: options.profile,
    isGuest: options.isGuest,
    ownershipPolicy,
    notificationScope,
    notificationPort,
    taskAllowsNotification: taskParticipant.allowsNotification,
    goalAllowsNotification: goalParticipant.allowsNotification,
    isActive: options.isActive,
    isOwned: isParticipantOwned,
    now: options.now,
  });
}
