/**
 * Browser/mobile-safe Routine runtime seam (#1689 M2).
 *
 * Exposes the pure Routine domain/runtime logic, ports and PowerSync
 * persistence needed by the offline Capacitor WebView runtime. Every export
 * is imported from its concrete module — NOT the `server/infrastructure`
 * barrel — so Prisma adapters, `@memoflow/database`, Express and Node builtins
 * never enter the WebView bundle.
 */
export * from '../server/domain/routine';
export type {
  ActivitySensorPort,
  IdleSensorPort,
  ProtocolSessionPersistenceReceipt,
  ProtocolSessionStore,
  RoutineActivityEvent,
  RoutineActivityListener,
  RoutineActivitySnapshot,
  RoutineActivityState,
  RoutineInteractionApplyReceipt,
  RoutineOccurrenceClaimInput,
  RoutineOccurrenceCommitInput,
  RoutineOccurrenceLease,
  RoutineOccurrenceNotificationRequestInput,
  RoutineOccurrenceNotificationWriterPort,
  RoutineOccurrenceStore,
  RoutineOccurrenceTransactionHandle,
  RoutineOccurrenceFact,
  RoutineOccurrenceTruthStore,
  RoutineHistoryEntry,
  RoutineProfileStore,
  RoutinePreferencesStore,
  RoutineRuntimeContextStore,
  RoutineRuntimeContextUpdateReceipt,
  RoutineTemporaryOverrideStore,
  RoutineTerminalStatus,
  UserIdleObserved,
  UserResumeObserved,
} from '../server/domain/ports';

export {
  createRoutineActivitySensorRuntime,
  FakeActivitySensor,
  FakeIdleSensor,
  type CreateRoutineActivitySensorRuntimeOptions,
  type RoutineActivitySensorRuntime,
} from '../server/runtime/routine-activity';
export {
  createProtocolSessionRuntime,
  createInMemoryProtocolSessionStore,
  type CreateProtocolSessionRuntimeOptions,
  type InMemoryProtocolSessionStore,
  type ProtocolPhaseTransitionReceipt,
  type ProtocolSessionRecoveryReport,
  type ProtocolSessionRuntime,
  type ProtocolSessionRuntimeAction,
} from '../server/runtime/protocol';
export {
  ProtocolSessionNotFoundError,
  ProtocolSessionVersionConflictError,
} from '../server/domain/ports';
export {
  createElapsedRuntime,
  type CreateElapsedRuntimeOptions,
  type ElapsedGateState,
  type ElapsedOccurrenceDue,
  type ElapsedRoutineRegistration,
  type ElapsedRuntime,
  type ElapsedRuntimeSnapshot,
  type ElapsedSatisfactionReceipt,
} from '../server/runtime/elapsed';
export {
  createActiveUsageRuntime,
  type ActiveUsageAccumulatorSnapshot,
  type ActiveUsageGateState,
  type ActiveUsageNaturalBreakSatisfied,
  type ActiveUsageOccurrenceDue,
  type ActiveUsageRoutineRegistration,
  type ActiveUsageSatisfactionReceipt,
  type ActiveUsageRuntime,
  type CreateActiveUsageRuntimeOptions,
} from '../server/runtime/active-usage';
export {
  INTERVENTION_ACTIVE_STATES,
  INTERVENTION_TERMINAL_STATES,
  createInterventionRuntime,
  type CreateInterventionRuntimeOptions,
  type InterventionActiveState,
  type InterventionCommand,
  type InterventionCompletionReason,
  type InterventionPolicy,
  type InterventionRuntime,
  type InterventionSnapshot,
  type InterventionState,
  type InterventionTerminalState,
  type InterventionTransitionReceipt,
  type InterventionTransitionRecord,
} from '../server/runtime/intervention';
export {
  AMBIENT_BREAK_CAPABILITY,
  PROTOCOL_BREAK_PHASE_CAPABILITIES,
  buildProtocolBreakCompletionFact,
  createProtocolBreakCreditRuntime,
  type AmbientBreakCreditRegistration,
  type AmbientBreakRoutineKind,
  type CreateProtocolBreakCreditRuntimeOptions,
  type ProtocolAmbientSatisfactionHistory,
  type ProtocolBreakCapability,
  type ProtocolBreakCompletionFact,
  type ProtocolBreakCreditReport,
  type ProtocolBreakCreditRuntime,
} from '../server/runtime/protocol-break-credit';
export {
  createDurableLocalRoutineRuntime,
  type CreateDurableLocalRoutineRuntimeOptions,
  type DurableLocalGateState,
  type DurableLocalOccurrenceDue,
  type DurableLocalOccurrenceSnapshot,
  type DurableLocalRoutineRegistration,
  type DurableLocalRoutineRuntime,
  type DurableLocalRoutineScanFailure,
  type DurableLocalTrigger,
  type DurableLocalSweepParticipant,
} from '../server/runtime/durable-local';
export { computeRoutineLocalElapsedPlan } from '../server/runtime/routine-local-plan';
export { createInMemoryRoutineRuntimeContextStore } from '../server/runtime/routine-runtime-context';

export {
  createRoutineCoachCommandService,
  type CreateRoutineCoachCommandServiceOptions,
  type RoutineCoachCommandPort,
  type RoutineDefinitionReceipt,
  type RoutinePreferencesReceipt,
  type RoutineProtocolMethodId,
  type RoutineRuntimeContextReceipt,
  type RoutineProtocolSessionReceipt,
  type RoutineTemporaryOverrideReceipt,
} from '../server/application/services/routine-coach-command.service';
export {
  createRoutineConfigurationQueryService,
  type CreateRoutineConfigurationQueryServiceOptions,
  type RoutineConfigurationQueryPort,
} from '../server/application/services/routine-configuration-query.service';

export {
  createPowerSyncClosureChecker,
  createRoutinePowerSyncRepositories,
  type RoutinePowerSyncRepositorySet,
} from '../server/infrastructure/powersync-repositories';
export { PowerSyncProtocolSessionStore } from '../server/infrastructure/routine-vnext/protocol-session-store.powersync';
export { PowerSyncRoutineOccurrenceTruthStore } from '../server/infrastructure/routine-vnext/routine-occurrence-truth-store.powersync';
export { PowerSyncRoutineProfileStore } from '../server/infrastructure/routine-vnext/routine-profile-store.powersync';
export { PowerSyncRoutinePreferencesStore } from '../server/infrastructure/routine-vnext/routine-preferences-store.powersync';
export {
  loadPowerSyncDurableLocalRoutineRegistrations,
  loadPowerSyncRoutineLocalRegistrations,
  type RoutineDefinitionLoadFailure,
  type RoutineLocalRegistrationsSnapshot,
  type RoutineRegistrationLoadOptions,
} from '../server/infrastructure/routine-vnext/routine-local-registrations.powersync';
export {
  createRoutineLocalOccurrenceMaterializer,
  type RoutineLocalMaterializationInput,
  type RoutineLocalMaterializationResult,
  type RoutineLocalOccurrenceMaterializer,
} from '../server/infrastructure/routine-schedule/routine-local-occurrence-materializer.powersync';
export { PowerSyncRoutineOccurrenceStore } from '../server/infrastructure/routine-schedule/routine-occurrence-store.powersync';
export { PowerSyncRoutineTemporaryOverrideStore } from '../server/infrastructure/routine-schedule/routine-temporary-override-store.powersync';
