export type {
  ActivitySensorPort,
  IdleSensorPort,
  RoutineActivityEvent,
  RoutineActivityListener,
  RoutineActivitySnapshot,
  RoutineActivityState,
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
  type ProtocolSessionPersistenceReceipt,
  type ProtocolSessionStore,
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
export { createInMemoryRoutineRuntimeContextStore } from '../server/runtime/routine-runtime-context';
export type {
  RoutineRuntimeContextStore,
  RoutineRuntimeContextUpdateReceipt,
} from '../server/domain/ports';
export {
  createRoutineCoachCommandService,
  type CreateRoutineCoachCommandServiceOptions,
  type RoutineCoachCommandPort,
  type RoutineDefinitionReceipt,
  type RoutinePreferencesReceipt,
  type RoutineRuntimeContextReceipt,
  type RoutineProtocolMethodId,
  type RoutineProtocolSessionReceipt,
  type RoutineTemporaryOverrideReceipt,
} from '../server/application/services/routine-coach-command.service';
export {
  createRoutineConfigurationQueryService,
  type CreateRoutineConfigurationQueryServiceOptions,
  type RoutineConfigurationQueryPort,
} from '../server/application/services/routine-configuration-query.service';
export {
  createRoutineOverrideChangedNotifier,
  createRoutineScheduleChangedNotifier,
} from '../server/infrastructure/routine-schedule/routine-override-change-notifier';
export { createRoutineBusinessDataPresence } from '../server/infrastructure/business-data-presence';

export {
  computeDurableElapsedNextOccurrence,
  computeRoutineScheduleRevision,
  type DurableElapsedOccurrenceSnapshot,
  type DurableElapsedNextOccurrence,
} from '../server/domain/routine/durable-elapsed';
export { computeRoutineNextEligibleOccurrence } from '../server/domain/routine';
export { computeRoutineLocalElapsedPlan } from '../server/runtime/routine-local-plan';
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
