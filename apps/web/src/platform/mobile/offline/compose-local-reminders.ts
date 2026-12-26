import type { IElectronDatabase } from '@memoflow/desktop-contracts';
import type { NotificationRequestedWriterPort } from '@memoflow/notification-contracts';
import {
  createDurableLocalRoutineRuntime,
  createInMemoryRoutineRuntimeContextStore,
  createRoutineLocalOccurrenceMaterializer,
  loadPowerSyncDurableLocalRoutineRegistrations,
  type DurableLocalRoutineScanFailure,
  type DurableLocalSweepParticipant,
  type RoutineRuntimeContextStore,
} from '@memoflow/routine/mobile';
import type { RecurrenceEnginePort } from '@memoflow/time';
import { ROUTINE_WATCH_TABLES } from './compose-routine';

class ScanAbortedError extends Error {
  constructor() {
    super('Local reminder scan aborted');
    this.name = 'ScanAbortedError';
  }
}

function isAbortOnlyFailure(error: unknown): boolean {
  if (error instanceof ScanAbortedError) return true;
  if (error instanceof Error && Array.isArray((error as { cause?: unknown }).cause)) {
    const causes = (error as { cause: unknown[] }).cause;
    return causes.length > 0 && causes.every((cause) => cause instanceof ScanAbortedError);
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
  readonly subscribeRoutineChanges?: (listener: () => void) => () => void;
  /** Non-Routine owners sharing the single foreground sweep. */
  readonly participants?: readonly DurableLocalSweepParticipant[];
  /** Foreground activity state; defaults to active while started. */
  readonly isActive?: () => boolean;
  /**
   * Optional multi-device ownership gate. Multi-device ownership policy is
   * intentionally undecided in this slice and remains host-configurable.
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

  const readIdentity = (): string => (disposed ? '' : options.getIdentityId().trim());
  const canAdmit = (): boolean =>
    !disposed && started && isActive() && isOwned() && Boolean(readIdentity());
  const isSessionCurrent = (generation: number, signal: AbortSignal): boolean =>
    !disposed && started && generation === sessionGeneration && !signal.aborted;

  const materializer = createRoutineLocalOccurrenceMaterializer({
    db: options.db,
    notificationRequestedWriter: options.notificationRequestedWriter,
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
    if (permanent) disposed = true;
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
