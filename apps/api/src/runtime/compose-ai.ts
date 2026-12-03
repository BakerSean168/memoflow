/** Web hosts expose AI storage contracts without composing an execution runtime. */
import type { PrismaClient } from '@memoflow/database';
import {
  AgentInstanceReadService,
  createAIModule,
  createAIPrismaRepositories,
  createAssistantConversationExternalReadPort,
  createAssistantConversationExternalSource,
  createAssistantConversationMessageCountSource,
  type AssistantConversationExternalReadPort,
  type IAgentInstanceReadPort,
  type IAITaskDashboardReadPort,
  type MastraStorageConfig,
  type AIModuleInstance,
} from '@memoflow/ai';
import { createAIApiModule, type AIApiModuleDef } from '@memoflow/ai/api';
import type { RepositoryApplicationPort } from '@memoflow/repository';
import { type GoalApplicationPort } from '@memoflow/goal';
import { type TaskApplicationPort } from '@memoflow/task';
import type { RoutineCoachCommandPort } from '@memoflow/routine/routine-runtime';
import { type IScheduleRepository, type ScheduleEventApplicationPort } from '@memoflow/schedule';
import type { NotificationInboxPort } from '@memoflow/notification';
import type { LabelService } from '@memoflow/label';
import type { GoalKnowledgeService, KnowledgeDocumentRefResolver } from '@memoflow/relation';
import type { UserTimeContextPort } from '@memoflow/time';

export interface ComposedAI {
  readonly module: AIApiModuleDef;
  readonly workflowRuntime: AIModuleInstance['workflowRuntime'];
  /** AI-owned Conversation shell portability capability for host registration. */
  readonly portableCapability: AIModuleInstance['portableCapability'];
  /**
   * Owner-scoped Assistant conversation port for hosts that need it.
   *
   * Exposed but not wired to any transport here: the API module handle keeps
   * owning HTTP/Electron conversation routes. External hosts (e.g. the cloud
   * MCP lane) consume it directly instead of re-assembling the AI module.
   */
  readonly assistantConversation: AIModuleInstance['assistantConversation'];
  /**
   * Bounded external read projection of Assistant conversations (#977) for the
   * cloud MCP lane. Metadata-only listings, page-capped transcripts and
   * NOT_FOUND for cross-owner ids are owned by the AI application layer.
   */
  readonly assistantConversationExternal: AssistantConversationExternalReadPort;
  /** Owner-scoped AI Agent archive read port (#976); no repository reaches the gateway. */
  readonly agentInstanceRead: IAgentInstanceReadPort;
}

export interface ComposeAIDependencies {
  /** Shared API-lane Prisma client owned by apps/api. */
  readonly db: PrismaClient;
  /** The instance-bound application port of the already-composed repository handle. */
  readonly repositoryApiPort: RepositoryApplicationPort;
  /** Host-resolved repository storage base directory. */
  readonly repositoryStorageBaseDir: string;
  /** The shared Goal application port composed once by the API runtime. */
  readonly goalApplicationPort: GoalApplicationPort;
  /** The shared Task application port composed once by the API runtime. */
  readonly taskApplicationPort: TaskApplicationPort;
  /** Task-owned bounded read projection used by AI analytics. */
  readonly taskDashboardReadPort: IAITaskDashboardReadPort;
  /** Existing Shared Relation facade reused by GoalPlan V2. */
  readonly goalKnowledgeService: Pick<GoalKnowledgeService, 'link'>;
  /** Repository-owned stable KnowledgeDocumentRef resolver. */
  readonly knowledgeDocumentRefResolver: KnowledgeDocumentRefResolver;
  /** Identity-scoped Shared Label resolver reused by AI workflow application. */
  readonly labelService: LabelService;
  readonly routineCommandPort: RoutineCoachCommandPort;
  /** Schedule-owned Calendar Event read seam for Planner projections. */
  readonly scheduleEventApi: ScheduleEventApplicationPort;
  /** Notification-owned Fact/Inbox seam for AI reads and typed actions. */
  readonly notificationInbox: NotificationInboxPort;
  readonly scheduleRepository: IScheduleRepository;
  readonly userTimeContextPort: UserTimeContextPort;
  /** Host-selected persistent Mastra storage; API uses PostgreSQL. */
  readonly mastraStorage: MastraStorageConfig;
  /** Primary business database used for atomic Conversation/Attention change capture. */
  readonly workspaceEventsDatabase?: {
    connectionString: string;
    businessSchema?: string;
  };
}

export function composeAI(dependencies: ComposeAIDependencies): ComposedAI {
  const repositorySet = dependencies.workspaceEventsDatabase
    ? createAIPrismaRepositories(dependencies.db, dependencies.workspaceEventsDatabase)
    : createAIPrismaRepositories(dependencies.db);
  const instance = createAIModule({
    agentInstanceRepository: repositorySet.agentInstanceRepository,
    conversationRepository: repositorySet.conversationRepository,
    providerConfigRepository: repositorySet.providerConfigRepository,
    providerSecretVault: repositorySet.providerSecretVault,
    providerOnboardingSessionRepository: repositorySet.providerOnboardingSessionRepository,
    providerOnboardingCommitPort: repositorySet.providerOnboardingCommitPort,
    knowledgeIndexRepository: repositorySet.knowledgeIndexRepository,
    executionRecordPort: repositorySet.executionRecordPort,
    conversationAttentionPort: repositorySet.conversationAttentionPort,
  });

  return {
    module: createAIApiModule({ instance }),
    workflowRuntime: instance.workflowRuntime,
    portableCapability: instance.portableCapability,
    assistantConversation: instance.assistantConversation,
    assistantConversationExternal: createAssistantConversationExternalReadPort(
      createAssistantConversationExternalSource({
        shells: repositorySet.conversationRepository,
        counts: createAssistantConversationMessageCountSource(dependencies.db),
        history: {
          readMessages: async () => {
            throw new Error('Web AI 不可用，请使用桌面端 BYOA');
          },
        },
      }),
    ),
    agentInstanceRead: new AgentInstanceReadService(repositorySet.agentInstanceRepository),
  };
}
