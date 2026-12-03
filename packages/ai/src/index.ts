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
 * AI-VNEXT-07: legacy AIService*Adapter exports are removed — Mastra is the
 * only runtime. The ai-service runtime config is removed.
 */

export {
  createAIModule,
  createAIPowerSyncRepositories,
  createAIPrismaRepositories,
  createMastraStorage,
  ConversationShellSource,
  MastraAIRuntime,
  MastraModelResolver,
  ProviderWebResearchAdapter,
  type MastraStorageConfig,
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
  AIConversationMessagesPortableCapability,
  createAIConversationPortableCapability,
  createAIConversationMessagesPortableCapability,
  type IAIConversationRepository,
  type IAIProviderConfigRepository,
  KnowledgeCapturePersistenceAdapter,
  type GoalPlanMutationPort,
  type TaskPlanMutationPort,
  type KnowledgeCaptureMutationPort,
} from './server';
export {
  AIContextAssembler,
  aiContextInstruction,
  estimateAIContextTokens,
  readAIContextEnvelope,
  renderAIContextEnvelope,
  requireAIContextEnvelope,
  sanitizeAIContextValue,
  setAIContextRequestContext,
  type AIContextAssemblerOptions,
  type AIContextAssemblerPort,
  type AIContextAssemblyInput,
  type AIContextEntityInput,
  type AIContextSectionInput,
  type AIKnowledgeEvidenceInput,
} from './server/mastra/context';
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
export { LocalKnowledgeDraftRepository } from './server/infrastructure/adapters/powersync/local-knowledge-draft.repository';
export { LocalKnowledgeDraftService } from './server/local-agent/knowledge-draft.service';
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
  IAIModelSelectionValidationPort,
  AIModelSelectionInput,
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
  createAiMessageExportCapability,
  type AiProfileImportCapabilityOptions,
} from './server/infrastructure/ai-profile-import';

export type {
  AIWorkflowRuntimePort,
  ExternalWorkflowInvocation,
} from './server/mastra/runtime/workflow-runtime.port';

export type {
  PlatformContextService,
  ContextDocument,
  ContextChunk,
  ContextFilter,
  ContextWrite,
  ContextLayer,
} from './server/context/application/platform-context-service';
export { MarkdownContextService } from './server/context/infrastructure/markdown-context-service';
