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
 * AI execution is BYOA-only: external Agents run through the Desktop host and
 * the single aggregated MCP server. The retired built-in runtime and its
 * model/workflow adapters are not exported.
 */

export {
  createAIModule,
  createAIPowerSyncRepositories,
  createAIPrismaRepositories,
  ProviderWebResearchAdapter,
  type AIModuleDependencies,
  type AIModuleInstance,
  type AITransportModuleInstance,
  type AIModuleServices,
  type AIEvaluationOperationsPort,
  type AIKnowledgePort,
  type AIProviderManagementPort,
  type AssistantConversationPort,
  type AIModuleRuntimeContribution,
  type AIRuntimeContributionsInput,
  type AIPowerSyncRepositorySet,
  type AIPrismaRepositorySet,
  AIConversationPortableCapability,
  createAIConversationPortableCapability,
  type IAIConversationRepository,
  type IAIProviderConfigRepository,
} from './server';
export { AiGoalSurfaceLeasePrismaRepository } from './server/infrastructure/adapters/prisma/ai-goal-surface-lease.prisma';
export { AiGoalSurfaceLeasePowerSyncRepository } from './server/infrastructure/adapters/powersync/ai-goal-surface-lease.powersync';
export type {
  IGoalSurfaceLeaseRepository,
  GoalSurfaceLeaseGrant,
} from './server/application/ports/goal-surface-lease.port';
export { AIEvaluationReportFileAdapter } from './server/infrastructure';
export {
  LocalAgentRuntime,
  type LocalAgentSnapshotChange,
} from './server/local-agent/local-agent-runtime';
export { AgentInstanceRegistry } from './server/application/agent-instance/agent-instance.registry';
export {
  AgentInstanceReadService,
  projectAgentInstance,
} from './server/application/services/agent-instance-read.service';
export { AgentRegistryError } from './server/application/agent-instance/agent-instance.repository';
export { LocalAgentRepository } from './server/infrastructure/adapters/powersync/local-agent.repository';
export {
  LocalMcpClientRepository,
  type McpClientCredentialRef,
  type StoredMcpClient,
} from './server/infrastructure/adapters/powersync/local-mcp-client.repository';
export { LocalGatewayAuditRepository } from './server/infrastructure/adapters/powersync/local-gateway-audit.repository';
export { LocalConversationExternalReadSource } from './server/infrastructure/adapters/powersync/local-conversation-external-read.source';
export {
  LOCAL_CONVERSATION_EXTERNAL_FIELD_WHITELIST,
  registerLocalConversationReadTools,
} from './server/local-agent/local-conversation-tools';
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
export {
  ASSISTANT_CONVERSATION_EXTERNAL_LIMITS,
  createAssistantConversationExternalReadPort,
} from './server/application/services/assistant-conversation-external-projection';
export { createAssistantConversationExternalSource } from './server/application/services/assistant-conversation-external-source';
export type {
  AssistantConversationExternalSourceDependencies,
  AssistantConversationHistoryReader,
  AssistantConversationMessageCountSource,
} from './server/application/services/assistant-conversation-external-source';
export { createAssistantConversationMessageCountSource } from './server/infrastructure/adapters/prisma/assistant-conversation-message-count.prisma';
export type {
  AssistantConversationExternalAttachment,
  AssistantConversationExternalAttachmentFact,
  AssistantConversationExternalListQuery,
  AssistantConversationExternalMessage,
  AssistantConversationExternalMessageFact,
  AssistantConversationExternalReadPort,
  AssistantConversationExternalReadSource,
  AssistantConversationExternalRole,
  AssistantConversationExternalShellFact,
  AssistantConversationExternalStatus,
  AssistantConversationExternalSummary,
  AssistantConversationExternalSummaryPage,
  AssistantConversationExternalTranscript,
  AssistantConversationExternalTranscriptQuery,
} from './server/application/ports/assistant-conversation-external-read.port';
// Host capability ports are re-exported through the package root so desktop
// composers import only `@memoflow/ai` (no `/ports` subpath).
export type {
  MemoryCallContext,
  MemoryTurnContext,
  MemoryServicePort,
  MemoryProviderItem,
  MemoryProviderPort,
  MemoryTurnItem,
  MemoryTurnPort,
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

export {
  LocalAgentToolBridge,
  type LocalToolContext,
} from './server/local-agent/local-tool-bridge';
export {
  PermissionLocalRepository,
  PermissionPrismaRepository,
  PermissionPowerSyncRepository,
  permissionOperationForTool,
  goalPanelSubmitOperationId,
} from './server/permissions';
export { createAiBusinessDataPresence } from './server/infrastructure/business-data-presence';
export {
  createAiPrismaPortableCapability,
  createAiProfileImportCapabilities,
} from './server/infrastructure/ai-profile-import';

export type {
  AIWorkflowRuntimePort,
  ExternalWorkflowInvocation,
} from './server/application/ports/workflow-runtime.port';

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
export {
  createMemoryService,
  MemoryBindingRecordSchema,
  type MemoryBindingRecord,
  type MemoryBindingStore,
  type MemoryDestination,
  type MemoryOwner,
  type MemoryService,
  type MemoryServiceOptions,
  type MemorySource,
} from './server/memory/memory-service';
