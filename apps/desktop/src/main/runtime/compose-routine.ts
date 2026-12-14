/**
 * Routine desktop composition root.
 *
 * The desktop main runtime owns the per-profile PowerSync database and selects
 * the canonical Routine vNext persistence adapters. This composer assembles the
 * owner command seam plus per-profile Elapsed/ActiveUsage/Intervention runtimes
 * and restores durable RoutineDefinition/Profile/Membership state on startup.
 *
 * It intentionally exposes no legacy reminder transport, CRUD module, or
 * retired template repository authority. Routine cloud Scheduler
 * projection/execution is retired (routine-local slice 6); the durable local
 * runtime below is the only Routine reminder generator.
 */

import type { IElectronDatabase } from '@memoflow/desktop-contracts';
import type { NotificationRequestedWriterPort } from '@memoflow/notification-contracts';
import type { RecurrenceEnginePort } from '@memoflow/time';
import {
  buildRoutineOccurrenceNotificationRequest,
  createRoutineLocalOccurrenceMaterializer,
  createRoutineOccurrenceNotificationWriter,
  createRoutinePowerSyncRepositories,
  createRoutinePortableCapability,
  createRoutineNotificationAttentionReader,
  loadPowerSyncDurableLocalRoutineRegistrations,
  loadPowerSyncRoutineLocalRegistrations,
} from '@memoflow/routine';
import {
  createInterventionRuntime,
  createElapsedRuntime,
  createActiveUsageRuntime,
  createRoutineActivitySensorRuntime,
  createProtocolBreakCreditRuntime,
  createDurableLocalRoutineRuntime,
  type DurableLocalRoutineRuntime,
  type DurableLocalSweepParticipant,
  type ProtocolBreakCreditRuntime,
  type InterventionPolicy,
  type InterventionRuntime,
  type AmbientBreakCreditRegistration,
  type ElapsedRuntime,
  type ActiveUsageRuntime,
  type ActiveUsageAccumulatorSnapshot,
  type ActiveUsageRoutineRegistration,
  type RoutineActivitySensorRuntime,
  createRoutineCoachCommandService,
  createRoutineConfigurationQueryService,
  createRoutineOverrideChangedNotifier,
  createRoutineScheduleChangedNotifier,
  createInMemoryRoutineRuntimeContextStore,
  type RoutineCoachCommandPort,
  type RoutineConfigurationQueryPort,
} from '@memoflow/routine/routine-runtime';
import type { IdleSensorPort } from '@memoflow/routine/routine-runtime';
import { WindowsIdleSensorAdapter } from '../modules/routine/windows-idle-sensor.adapter';

/** Dependencies the Routine composer needs from the desktop host runtime. */
export interface ComposeRoutineDesktopDependencies {
  /** PowerSync-backed desktop business database owned by the desktop main runtime. 桌面主进程持有的 PowerSync 桌面业务数据库。 */
  readonly onRoutineDeleted?: (input: { identityId: string; routineId: string }) => Promise<void>;
  readonly db: IElectronDatabase;
  /** Active profile owner used to project only this tenant's local Routine lanes. */
  readonly identityId: string;
  /**
   * Canonical NotificationRequested writer shared with the Notification module.
   * Local Routine due events must persist the same notification intent as the
   * Scheduler/WallClock lane.
   */
  readonly notificationRequestedWriter: NotificationRequestedWriterPort;
  /** Optional per-profile sink for protocol break completion credit. */
  readonly protocolBreakCreditRuntime?: ProtocolBreakCreditRuntime;
  readonly idleSensor?: IdleSensorPort;
  readonly protocolBreakRegistrations?: readonly AmbientBreakCreditRegistration[];
  /** Presentation escalation timing only; method configuration will replace this default in ROUTINE-5301/5302. */
  readonly interventionPolicy?: InterventionPolicy;
  /** Optional Owner participants in this profile's one durable sweep. */
  readonly durableSweepParticipants?: readonly DurableLocalSweepParticipant[];
  /** Optional clock and sweep tuning; Desktop always owns durable Routine execution. */
  readonly durableLocalExecution?: {
    readonly now?: () => number;
    readonly recurrenceEngine?: RecurrenceEnginePort;
    readonly compensationIntervalMs?: number;
  };
}

const DEFAULT_DESKTOP_INTERVENTION_POLICY: InterventionPolicy = {
  gentleDurationMs: 2 * 60_000,
  graceDurationMs: 3 * 60_000,
  guidedDurationMs: 5 * 60_000,
  strictEnabled: false,
};

/** Composed Routine surface for the desktop host. */
export interface ComposedRoutineDesktop {
  /** Routine Coach owner-domain command seam for approved AI/product orchestration. */
  readonly routineCommandPort: RoutineCoachCommandPort;
  readonly notificationAttentionReader: ReturnType<typeof createRoutineNotificationAttentionReader>;
  /** Owner-backed read projection for the renderer configuration center. */
  readonly routineQueryPort: RoutineConfigurationQueryPort;
  readonly portableCapability: ReturnType<typeof createRoutinePortableCapability>;
  /** Per-profile local Routine intervention truth shared by occurrence coordinators and InterventionWindow. */
  readonly interventionRuntime: InterventionRuntime;
  readonly protocolBreakCreditRuntime: ProtocolBreakCreditRuntime;
  /** Per-profile local timing/runtime truth. */
  readonly activityRuntime: RoutineActivitySensorRuntime;
  readonly elapsedRuntime: ElapsedRuntime;
  readonly activeUsageRuntime: ActiveUsageRuntime;
  /** Register one ActiveUsage routine and optional explicit protocol-break compatibility. */
  readonly registerActiveUsageRoutine: (input: {
    readonly activeUsage: ActiveUsageRoutineRegistration;
    readonly credit?: AmbientBreakCreditRegistration | null;
  }) => void;
  /** Compatibility name retained for the ROUTINE-4203 composition seam. */
  readonly registerProtocolBreakRoutine: (input: {
    readonly credit: AmbientBreakCreditRegistration;
    readonly activeUsage: ActiveUsageRoutineRegistration;
  }) => void;
  /** Reload durable vNext RoutineDefinition/Profile/Membership state for this profile. */
  readonly refreshLocalRoutineRegistrations: () => Promise<void>;
  /** Wait until queued local occurrence/interaction persistence has settled. */
  readonly flushRoutineOccurrencePersistence: () => Promise<void>;
  /** Per-profile durable Elapsed/WallClock coordinator; started/stopped with the profile. */
  readonly durableLocalRuntime: DurableLocalRoutineRuntime;
}

/**
 * Compose the per-profile Routine owner/runtime surface from the desktop
 * runtime database. The returned object is intentionally transport-free; host
 * windows consume only the explicit Routine command/runtime ports.
 */
export function composeRoutine(
  dependencies: ComposeRoutineDesktopDependencies,
): ComposedRoutineDesktop {
  const repositories = createRoutinePowerSyncRepositories(dependencies.db);
  const notificationWriter = createRoutineOccurrenceNotificationWriter(
    dependencies.notificationRequestedWriter,
  );
  const runtimeContextStore = createInMemoryRoutineRuntimeContextStore();
  const durableMaterializer = createRoutineLocalOccurrenceMaterializer({
    db: dependencies.db,
    notificationRequestedWriter: dependencies.notificationRequestedWriter,
  });
  const durableLocalRuntime = createDurableLocalRoutineRuntime({
    now: dependencies.durableLocalExecution?.now,
    loadRegistrations: () =>
      loadPowerSyncDurableLocalRoutineRegistrations(
        dependencies.db,
        dependencies.identityId,
        runtimeContextStore.get({ identityId: dependencies.identityId }),
      ),
    recurrenceEngine: dependencies.durableLocalExecution?.recurrenceEngine,
    compensationIntervalMs: dependencies.durableLocalExecution?.compensationIntervalMs,
    sweepParticipants: dependencies.durableSweepParticipants,
    onOccurrenceDue: async (event) => {
      await durableMaterializer.materialize({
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
  let refreshLocalRoutineRegistrations: () => Promise<void> = async () => {};
  let occurrencePersistenceTail: Promise<void> = Promise.resolve();
  /**
   * Failed writes are retained, not just reported. A quit that a failed flush
   * vetoed leaves the Profile active; the next flush must re-run the actual
   * write, otherwise draining the empty tail would silently drop the due fact.
   */
  const pendingOccurrencePersistence: Array<() => Promise<void>> = [];
  const enqueueOccurrencePersistence = (
    work: () => Promise<void>,
    onFailure?: () => void,
  ): void => {
    occurrencePersistenceTail = occurrencePersistenceTail.then(work).catch(() => {
      pendingOccurrencePersistence.push(work);
      onFailure?.();
    });
  };
  const flushRoutineOccurrencePersistence = async (): Promise<void> => {
    await occurrencePersistenceTail;
    while (pendingOccurrencePersistence.length > 0) {
      // Keep the item at the head until it succeeds so a later flush can retry
      // the exact same write (the sensor may have been stopped and restarted).
      await pendingOccurrencePersistence[0]!();
      pendingOccurrencePersistence.shift();
    }
  };

  const routineQueryPort = createRoutineConfigurationQueryService({
    occurrenceTruthStore: repositories.routineOccurrenceTruthStore,
    routineProfileStore: repositories.routineProfileStore,
    routinePreferencesStore: repositories.routinePreferencesStore,
    runtimeContextStore,
    temporaryOverrideStore: repositories.routineTemporaryOverrideStore,
    localRuntimeAvailable: true,
    now: dependencies.durableLocalExecution?.now,
  });

  const interventionRuntime = createInterventionRuntime();
  const interventionPolicy = {
    ...DEFAULT_DESKTOP_INTERVENTION_POLICY,
    ...(dependencies.interventionPolicy ?? {}),
  };
  const runtimeNow = (): number =>
    Number(dependencies.durableLocalExecution?.now?.() ?? Date.now());
  /**
   * A fact completed on another host is authoritative. The owner window must
   * stop presenting that generation even though this device never executed the
   * completion command itself.
   */
  const withdrawIntervention = (occurrenceKey: string): void => {
    const current = interventionRuntime.getSnapshot(occurrenceKey);
    if (!current) return;
    if (
      current.state === 'Completed' ||
      current.state === 'Dismissed' ||
      current.state === 'Escaped'
    ) {
      return;
    }
    interventionRuntime.execute(occurrenceKey, {
      action: 'dismiss',
      at: Math.max(runtimeNow(), Number(current.dueAt), Number(current.snoozeUntil ?? 0)),
    });
  };
  /**
   * Persisted occurrence facts own generation advancement. A local in-memory
   * snapshot may only retain accumulated progress while it is on the same
   * generation; a remote terminal fact advances the lane and withdraws the
   * stale presentation instead of pinning this desktop to the old generation.
   */
  const reconcileActiveUsageSnapshot = (
    routineId: string,
    live: ActiveUsageAccumulatorSnapshot | null,
    persisted: ActiveUsageAccumulatorSnapshot | null | undefined,
  ): ActiveUsageAccumulatorSnapshot | null | undefined => {
    if (persisted == null) return live;
    if (live == null) return persisted;
    if (persisted.generation <= live.generation) return live;
    withdrawIntervention(`routine:${routineId}:active-usage:${live.generation}`);
    return persisted;
  };
  const completeInterventionNaturally = (occurrenceKey: string, at: number): void => {
    if (!interventionRuntime.getSnapshot(occurrenceKey)) return;
    interventionRuntime.execute(occurrenceKey, { action: 'natural-stop', at });
  };
  const idleSensor =
    dependencies.idleSensor ?? new WindowsIdleSensorAdapter({ idleThresholdMs: 5 * 60_000 });
  const activityRuntime = createRoutineActivitySensorRuntime({
    idleSensor,
    idleThresholdMs: 5 * 60_000,
  });
  const activeUsageRuntime = createActiveUsageRuntime({
    activitySensor: activityRuntime,
    onOccurrenceDue: (event) => {
      enqueueOccurrencePersistence(
        async () => {
          const occurrence = await repositories.routineOccurrenceTruthStore.ensureOpenOccurrence({
            identityId: event.identityId,
            routineId: event.routineId,
            occurrenceKey: event.occurrenceKey,
            triggerKind: 'ActiveUsage',
            becameDueAt: event.dueAt,
            sourceRevision: event.generation,
          });
          if (occurrence.resolutionState !== 'Open') {
            // Another host already completed this generation. The threshold hit
            // must advance the local lane instead of only latching the marker,
            // otherwise this desktop stays pinned to the completed generation.
            activeUsageRuntime.markSatisfied({
              identityId: event.identityId,
              routineId: event.routineId,
              occurrenceKey: event.occurrenceKey,
              at: Number(occurrence.resolvedAt ?? event.dueAt),
            });
            withdrawIntervention(event.occurrenceKey);
            return;
          }
          const routine = await repositories.routineProfileStore.findDefinition({
            identityId: event.identityId,
            routineId: event.routineId,
          });
          if (!routine) {
            throw new Error(
              `Routine '${event.routineId}' disappeared before ActiveUsage due delivery`,
            );
          }
          await notificationWriter.enqueueRoutineOccurrenceRequested(
            buildRoutineOccurrenceNotificationRequest({
              identityId: event.identityId,
              routineId: event.routineId,
              occurrenceKey: event.occurrenceKey,
              ...(event.notificationOccurrenceKey
                ? { notificationOccurrenceKey: event.notificationOccurrenceKey }
                : {}),
              scheduledFor: Number(occurrence.becameDueAt),
              sourceRevision: event.generation,
              routineName: routine.name,
              routineDescription: routine.description,
            }),
          );
          interventionRuntime.createDue({
            identityId: event.identityId,
            routineId: event.routineId,
            occurrenceKey: event.occurrenceKey,
            dueAt: occurrence.becameDueAt,
            policy: interventionPolicy,
          });
        },
        () => activeUsageRuntime.rearmOccurrence(event.identityId, event.routineId),
      );
    },
    onNaturalBreakSatisfied: (event) => {
      enqueueOccurrencePersistence(async () => {
        await repositories.routineOccurrenceTruthStore.ensureOpenOccurrence({
          identityId: event.identityId,
          routineId: event.routineId,
          occurrenceKey: event.occurrenceKey,
          triggerKind: 'ActiveUsage',
          becameDueAt: event.satisfiedAt,
          sourceRevision: event.generation,
        });
        await repositories.routineOccurrenceTruthStore.resolveOccurrence({
          identityId: event.identityId,
          routineId: event.routineId,
          occurrenceKey: event.occurrenceKey,
          state: 'Satisfied',
          resolutionKind: 'NaturalBreakCredit',
          resolvedAt: event.satisfiedAt,
          reason: `Natural idle break ${event.idleDurationMs}ms`,
        });
        completeInterventionNaturally(event.occurrenceKey, Number(event.satisfiedAt));
      });
    },
  });
  const elapsedRuntime = createElapsedRuntime({
    onOccurrenceDue: (event) => {
      enqueueOccurrencePersistence(
        async () => {
          const occurrence = await repositories.routineOccurrenceTruthStore.ensureOpenOccurrence({
            identityId: event.identityId,
            routineId: event.routineId,
            occurrenceKey: event.occurrenceKey,
            triggerKind: 'Elapsed',
            becameDueAt: event.dueAt,
            sourceRevision: event.anchorRevision,
          });
          if (occurrence.resolutionState !== 'Open') return;
          const routine = await repositories.routineProfileStore.findDefinition({
            identityId: event.identityId,
            routineId: event.routineId,
          });
          if (!routine) {
            throw new Error(`Routine '${event.routineId}' disappeared before Elapsed due delivery`);
          }
          await notificationWriter.enqueueRoutineOccurrenceRequested(
            buildRoutineOccurrenceNotificationRequest({
              identityId: event.identityId,
              routineId: event.routineId,
              occurrenceKey: event.occurrenceKey,
              ...(event.notificationOccurrenceKey
                ? { notificationOccurrenceKey: event.notificationOccurrenceKey }
                : {}),
              scheduledFor: Number(occurrence.becameDueAt),
              sourceRevision: event.anchorRevision,
              routineName: routine.name,
              routineDescription: routine.description,
            }),
          );
          interventionRuntime.createDue({
            identityId: event.identityId,
            routineId: event.routineId,
            occurrenceKey: event.occurrenceKey,
            dueAt: occurrence.becameDueAt,
            policy: interventionPolicy,
          });
        },
        () => elapsedRuntime.rearmOccurrence(event.identityId, event.routineId),
      );
    },
  });
  // Completion feedback is part of the command seam so every response surface
  // (desktop popup, in-app notification, InterventionWindow, AI) re-arms the
  // same local lane through respondToOccurrence instead of re-implementing it.
  const overrideChangedNotifier = createRoutineOverrideChangedNotifier();
  const scheduleChangedNotifier = createRoutineScheduleChangedNotifier();
  const routineCommandPort = createRoutineCoachCommandService({
    onRoutineDeleted: async ({ identityId, routineId }) => {
      // A deleted routine must not resurrect its intervention window at
      // snooze expiry: revoke its sessions before orphan cleanup.
      interventionRuntime.revokeRoutine({ identityId, routineId });
      await dependencies.onRoutineDeleted?.({ identityId, routineId });
    },
    routineProfileStore: repositories.routineProfileStore,
    routinePreferencesStore: repositories.routinePreferencesStore,
    runtimeContextStore,
    temporaryOverrideStore: repositories.routineTemporaryOverrideStore,
    occurrenceTruthStore: repositories.routineOccurrenceTruthStore,
    protocolSessionStore: repositories.protocolSessionStore,
    onOverrideChanged: async (input) => {
      overrideChangedNotifier(input);
      await refreshLocalRoutineRegistrations();
    },
    onScheduleChanged: async (input) => {
      scheduleChangedNotifier(input);
      await refreshLocalRoutineRegistrations();
    },
    onOccurrenceResponded: async (event) => {
      const { identityId, routineId, occurrenceKey, triggerKind, at } = event;
      // One unified path for every response surface. Snooze re-arms the same
      // generation so the local runtime re-presents the occurrence once its
      // override expires; complete/skip advance the next generation and restart
      // timing. The occurrenceKey guard makes a stale/duplicate response a no-op
      // instead of advancing an already-advanced generation.
      if (triggerKind === 'ActiveUsage') {
        if (event.action === 'snooze') {
          activeUsageRuntime.rearmOccurrence(identityId, routineId, occurrenceKey);
        } else {
          activeUsageRuntime.markSatisfied({ identityId, routineId, occurrenceKey, at });
        }
      } else if (triggerKind === 'Elapsed') {
        if (event.action === 'snooze') {
          elapsedRuntime.rearmOccurrence(identityId, routineId, occurrenceKey);
        } else {
          elapsedRuntime.markSatisfied({ identityId, routineId, occurrenceKey, at });
        }
      }
      // Converge the already-presented intervention window with the business
      // response: completing/skipping/snoozing from the notification card or
      // in-app notification must withdraw it instead of letting it escalate.
      if (interventionRuntime.getSnapshot(occurrenceKey)) {
        if (event.action === 'complete') {
          interventionRuntime.execute(occurrenceKey, { action: 'complete', at });
        } else if (event.action === 'skip') {
          interventionRuntime.execute(occurrenceKey, { action: 'dismiss', at });
        } else if (event.action === 'snooze') {
          interventionRuntime.execute(occurrenceKey, {
            action: 'snooze',
            durationMs: event.snoozeDurationMs,
            at,
          });
        }
      }
      await refreshLocalRoutineRegistrations();
    },
    onProfileActiveChanged: async ({ identityId }) => {
      if (identityId === dependencies.identityId) await refreshLocalRoutineRegistrations();
    },
    onGlobalEnabledChanged: async ({ identityId }) => {
      if (identityId === dependencies.identityId) await refreshLocalRoutineRegistrations();
    },
  });
  const protocolBreakCreditRuntime =
    dependencies.protocolBreakCreditRuntime ??
    createProtocolBreakCreditRuntime({
      activeUsage: activeUsageRuntime,
      registrations: dependencies.protocolBreakRegistrations ?? [],
      onRoutineSatisfied: (entry) => {
        enqueueOccurrencePersistence(async () => {
          await repositories.routineOccurrenceTruthStore.ensureOpenOccurrence({
            identityId: entry.identityId,
            routineId: entry.routineId,
            occurrenceKey: entry.activeUsage.occurrenceKey,
            triggerKind: 'ActiveUsage',
            becameDueAt: entry.satisfiedAt,
            sourceRevision: entry.activeUsage.completedGeneration,
          });
          await repositories.routineOccurrenceTruthStore.resolveOccurrence({
            identityId: entry.identityId,
            routineId: entry.routineId,
            occurrenceKey: entry.activeUsage.occurrenceKey,
            state: 'Satisfied',
            resolutionKind: 'ProtocolBreakCredit',
            resolvedAt: entry.satisfiedAt,
            reason: `Protocol break ${entry.breakFactId}`,
          });
          completeInterventionNaturally(entry.activeUsage.occurrenceKey, Number(entry.satisfiedAt));
        });
      },
    });
  const locallyRegisteredElapsedRoutineIds = new Set<string>();
  const locallyRegisteredActiveUsageRoutineIds = new Set<string>();
  const registerActiveUsageRoutine = (input: {
    readonly activeUsage: ActiveUsageRoutineRegistration;
    readonly credit?: AmbientBreakCreditRegistration | null;
  }): void => {
    if (input.credit) {
      if (!protocolBreakCreditRuntime.register) {
        throw new TypeError('Protocol break credit runtime does not support registration');
      }
      protocolBreakCreditRuntime.register(input.credit);
    }
    try {
      activeUsageRuntime.registerRoutine(input.activeUsage);
    } catch (error) {
      if (input.credit) {
        protocolBreakCreditRuntime.unregister?.(input.credit.identityId, input.credit.routineId);
      }
      throw error;
    }
  };
  const registerProtocolBreakRoutine = (input: {
    readonly credit: AmbientBreakCreditRegistration;
    readonly activeUsage: ActiveUsageRoutineRegistration;
  }): void => registerActiveUsageRoutine(input);
  refreshLocalRoutineRegistrations = async (): Promise<void> => {
    const runtimeContext = runtimeContextStore.get({ identityId: dependencies.identityId });
    const [snapshot, durableRegistrations] = await Promise.all([
      loadPowerSyncRoutineLocalRegistrations(
        dependencies.db,
        dependencies.identityId,
        runtimeContext,
      ),
      loadPowerSyncDurableLocalRoutineRegistrations(
        dependencies.db,
        dependencies.identityId,
        runtimeContext,
      ),
    ]);
    const restoredElapsedSnapshots = new Map(
      [...locallyRegisteredElapsedRoutineIds].flatMap((routineId) => {
        const restored = elapsedRuntime.getSnapshot(dependencies.identityId, routineId);
        return restored ? [[routineId, restored] as const] : [];
      }),
    );
    const restoredActiveUsageSnapshots = new Map(
      [...locallyRegisteredActiveUsageRoutineIds].flatMap((routineId) => {
        const restored = activeUsageRuntime.getSnapshot(dependencies.identityId, routineId);
        return restored ? [[routineId, restored] as const] : [];
      }),
    );
    for (const routineId of locallyRegisteredElapsedRoutineIds) {
      elapsedRuntime.unregisterRoutine(dependencies.identityId, routineId);
    }
    for (const routineId of locallyRegisteredActiveUsageRoutineIds) {
      activeUsageRuntime.unregisterRoutine(dependencies.identityId, routineId);
      protocolBreakCreditRuntime.unregister?.(dependencies.identityId, routineId);
    }
    locallyRegisteredElapsedRoutineIds.clear();
    locallyRegisteredActiveUsageRoutineIds.clear();

    for (const elapsed of snapshot.elapsed) {
      elapsedRuntime.registerRoutine({
        ...elapsed,
        restoredSnapshot:
          restoredElapsedSnapshots.get(elapsed.routineId) ?? elapsed.restoredSnapshot,
      });
      locallyRegisteredElapsedRoutineIds.add(elapsed.routineId);
    }

    const credits = new Map(
      snapshot.protocolBreakCredits.map((credit) => [credit.routineId, credit] as const),
    );
    for (const activeUsage of snapshot.activeUsage) {
      const reconciledSnapshot = reconcileActiveUsageSnapshot(
        activeUsage.routineId,
        restoredActiveUsageSnapshots.get(activeUsage.routineId) ?? null,
        activeUsage.restoredSnapshot,
      );
      registerActiveUsageRoutine({
        activeUsage: {
          ...activeUsage,
          ...(reconciledSnapshot ? { restoredSnapshot: reconciledSnapshot } : {}),
        },
        credit: credits.get(activeUsage.routineId) ?? null,
      });
      locallyRegisteredActiveUsageRoutineIds.add(activeUsage.routineId);
    }

    // Intervention sessions converge with the registered plan set: a routine
    // deleted (or whose plan became invalid) on any surface loses its
    // sessions here, so a snoozed window cannot resurrect at expiry.
    const interventionRoutineIds = new Set([
      ...locallyRegisteredElapsedRoutineIds,
      ...locallyRegisteredActiveUsageRoutineIds,
    ]);
    for (const session of interventionRuntime.listActive()) {
      if (
        session.identityId === dependencies.identityId &&
        !interventionRoutineIds.has(session.routineId)
      ) {
        interventionRuntime.revokeRoutine({
          identityId: session.identityId,
          routineId: session.routineId,
        });
      }
    }

    durableLocalRuntime.replaceRegistrations(durableRegistrations);
    await durableLocalRuntime.advance();
  };

  return {
    routineCommandPort,
    notificationAttentionReader: createRoutineNotificationAttentionReader({
      routineProfileStore: repositories.routineProfileStore,
      occurrenceTruthStore: repositories.routineOccurrenceTruthStore,
      temporaryOverrideStore: repositories.routineTemporaryOverrideStore,
    }),
    routineQueryPort,
    portableCapability: createRoutinePortableCapability(repositories),
    interventionRuntime,
    protocolBreakCreditRuntime,
    activityRuntime,
    elapsedRuntime,
    activeUsageRuntime,
    registerActiveUsageRoutine,
    registerProtocolBreakRoutine,
    refreshLocalRoutineRegistrations,
    flushRoutineOccurrencePersistence,
    durableLocalRuntime,
  };
}
