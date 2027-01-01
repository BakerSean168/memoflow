/**
 * @memoflow/ai
 *
 * AI module runtime root.
 *
 * Public AI contracts are centralized in `@memoflow/ai-contracts`.
 * Root exports are limited to the canonical server composition roots:
 * ingredient factories, set types, module factory, runtime contribution
 * factories and port types. Client / API / Electron seams use dedicated
 * subpaths.
 *
 * Desktop delegates Agent execution and MCP to the pinned T3 runtime.
 * This package contributes business tools and their permission checks.
 */

export {
  createAIBusinessModule,
  createAIBusinessRepositories,
  createAIPowerSyncRepositories,
  createAIPrismaRepositories,
  ProviderWebResearchAdapter,
  type AIModuleDependencies,
  type AIModuleInstance,
  type AITransportModuleInstance,
  type AIModuleServices,
  type AIEvaluationOperationsPort,
  type AIProviderManagementPort,
  type AIModuleRuntimeContribution,
  type AIRuntimeContributionsInput,
  type AIPowerSyncRepositorySet,
  type AIPrismaRepositorySet,
  type IAIProviderConfigRepository,
} from './server';
export { AiGoalSurfaceLeasePrismaRepository } from './server/infrastructure/adapters/prisma/ai-goal-surface-lease.prisma';
export { AiGoalSurfaceLeasePowerSyncRepository } from './server/infrastructure/adapters/powersync/ai-goal-surface-lease.powersync';
export type {
  IGoalSurfaceLeaseRepository,
  GoalSurfaceLeaseGrant,
} from './server/application/ports/goal-surface-lease.port';
export { AIEvaluationReportFileAdapter } from './server/infrastructure';
export { AgentInstanceRegistry } from './server/application/agent-instance/agent-instance.registry';
export {
  AgentInstanceReadService,
  projectAgentInstance,
} from './server/application/services/agent-instance-read.service';
export { AgentRegistryError } from './server/application/agent-instance/agent-instance.repository';
export { LocalAgentRepository } from './server/infrastructure/adapters/powersync/local-agent.repository';
export {
  projectAIOwnerActivity,
  mergeAIActivityItems,
  type AIOwnerActivityGoalFact,
  type AIOwnerActivityTaskPlanFact,
  type AIOwnerActivityTaskOccurrenceFact,
  type AIOwnerActivityScheduleFact,
  type ProjectAIOwnerActivityInput,
} from './server/application/services/owner-activity-projection';
export {
  projectPlannerCalendarEntry,
  projectPlannerTaskOccurrence,
  type PlannerProductTimePort,
} from './server/application/services/planner-owner-projection';
export {
  projectNotificationAction,
  projectNotificationFact,
  projectNotificationInboxPage,
} from './server/application/services/notification-owner-projection';
export {
  projectSelectedGoalContext,
  projectSelectedTaskContext,
} from './server/application/services/selected-entity-owner-projection';
// Host capability ports are re-exported through the package root so desktop
// composers import only `@memoflow/ai` (no `/ports` subpath).
export type {
  AnalyticsOwnerReads,
  AnalyticsScheduleItem,
  AnalyticsTaskBoard,
  AnalyticsTaskDashboard,
  AnalyticsQueryContext,
  IAITaskDashboardReadPort,
  IAnalyticsReadPort,
  IAIActivityReadPort,
  AIActivityItem,
  IAIModelCapabilitySnapshotPort,
  IAIModelCatalogPort,
  AIModelCapabilitySnapshotInput,
  AIModelCatalogSnapshotInput,
  IKnowledgeSourcePort,
  IAIWebResearchPort,
  AIWebResearchCapabilityInput,
  AIWebResearchInput,
  AIWebResearchResult,
  IAISelectedEntityContextReadPort,
  AISelectedEntityContextProjection,
  AISelectedEntityContextReadInput,
  IKnowledgeNotePersistencePort,
  IKnowledgeNoteWritePort,
  KnowledgeNoteWriteReceipt,
  WriteKnowledgeNoteInput,
  WriteKnowledgeNoteResult,
  IAIRoutineCommandPort,
  IAIPlannerReadPort,
  IAINotificationReadPort,
  AIProtocolMethodId,
  AIWallClockTriggerInput,
  AIElapsedTriggerInput,
  AIActiveUsageTriggerInput,
  AIRoutineTriggerInput,
  AIRoutineCreateInput,
  AIRoutineCommandReceipt,
  AIPlannerRange,
  AIPlannerWindowSummary,
  AIPlannerConflictSummary,
  AINotificationFactProjection,
  AINotificationActionReceipt,
  AIUnreadNotificationSummary,
  IAgentInstanceReadPort,
  AgentInstanceProjection,
} from './ports';
// Durable Goal/Task plan host bindings. The behaviour lives in
// `@memoflow/ai/adapters`; hosts still type their bindings against the port.
export type { GoalPlanMutationPort } from './server/application/ports/goal-plan-mutation.port';
export type { TaskPlanMutationPort } from './server/application/ports/task-plan-mutation.port';

export type { LocalToolContext } from './server/application/ports/local-tool-context';
export {
  evaluatePermission,
  type PermissionDecision,
  type PermissionPreset,
  type PermissionRule,
} from './server/permissions/permission-policy';
export type { PermissionSettings } from '@memoflow/ai-contracts';
export {
  resolveApplicationAccess,
  migrateLegacyPermissions,
  selectApplicationAccess,
  selectDefaultBuiltInAccess,
  PermissionLocalRepository,
  PermissionPrismaRepository,
  PermissionPowerSyncRepository,
  permissionOperationForTool,
  goalPanelSubmitOperationId,
  PermissionRevisionConflictError,
  PermissionStorageInvalidError,
} from './server/permissions';
export { createAiBusinessDataPresence } from './server/infrastructure/business-data-presence';

export type {
  PlatformContextService,
  ContextDocument,
  ContextChunk,
  ContextSearchHit,
  ContextFilter,
  ContextWrite,
  ContextLayer,
  ContextServiceErrorCode,
} from './server/context/application/platform-context-service';
export { ContextServiceError } from './server/context/application/platform-context-service';
export { MarkdownContextService } from './server/context/infrastructure/markdown-context-service';
export { executeAuthorized, PermissionDeniedError } from './server/permissions/authorize';
export {
  OPERATIVE_GRANT_TTL_MS,
  createOperativePlanGrant,
  operativeGrantActive,
  operativeGrantId,
  rememberOperativePlanGrant,
  revokeOperativePlanGrant,
  type OperativePlanGrant,
} from './server/permissions/operative-grant';
