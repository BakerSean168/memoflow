/**
 * AI Electron composition root — desktop lane host runtime.
 * AI Electron 组合根 —— desktop lane 宿主运行时。
 *
 * This is the desktop-lane composition root for AI. The desktop main runtime
 * owns the per-profile PowerSync database (IElectronDatabase), so it selects the
 * PowerSync persistence adapters, builds the Mastra runtime, wires the host-owned
 * knowledge persistence/source and analytics read ports plus canonical Goal/Task
 * workflow mutation ports, assembles the transport-neutral
 * `AIModuleInstance`, and turns it into an already-bound `IElectronModule`-
 * compatible handle via `createAIElectronModule`. Stream/session handling stays
 * in the Electron transport file.
 *
 * ADR-120: Mastra owns built-in conversations and workflows; local Agents are optional. The Python AIService adapters and
 * ai-service runtime config are removed.
 */

import type { IElectronDatabase } from '@memoflow/desktop-contracts';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { GoalApplicationPort } from '@memoflow/goal';
import type { RoutineCoachCommandPort } from '@memoflow/routine/routine-runtime';
import type { ScheduleEventApplicationPort } from '@memoflow/schedule';
import type { NotificationInboxPort } from '@memoflow/notification';
import type { TaskApplicationPort } from '@memoflow/task';
import type { LabelService } from '@memoflow/label';
import type {
  GoalKnowledgeService,
  KnowledgeDocumentRefResolver,
  RelationService,
} from '@memoflow/relation';
import type { UserTimeContextPort } from '@memoflow/time';
import {
  AIEvaluationReportFileAdapter,
  AIContextAssembler,
  AgentInstanceReadService,
  createAIModule,
  createAIPowerSyncRepositories,
  createMastraStorage,
  ConversationShellSource,
  KnowledgeCapturePersistenceAdapter,
  MarkdownContextService,
  MastraAIRuntime,
  PermissionLocalRepository,
  AiGoalSurfaceLeasePowerSyncRepository,
  LocalAgentRuntime,
  LocalAgentRepository,
  LocalMcpClientRepository,
  MastraModelResolver,
  AgentInstanceRegistry,
  ProviderWebResearchAdapter,
  type LocalAgentSnapshotChange,
  type MastraStorageConfig,
  type IAnalyticsReadPort,
  type IKnowledgeNotePersistencePort,
  type IKnowledgeNoteWritePort,
  type IKnowledgeSourcePort,
  type AIModuleInstance,
  type PlatformContextService,
} from '@memoflow/ai';
import { createAIElectronModule, type AIElectronModuleDef } from '@memoflow/ai/electron';
import { createDesktopLocalAgentTools } from '../modules/ai/local-agent-tools';
import type { IDesktopNativePanelBridge } from '../modules/ai/desktop-native-panel-bridge';
import { DesktopGoalPlanMutationAdapter } from '../modules/ai/goal-plan-mutation.adapter';
import { DesktopTaskPlanMutationAdapter } from '../modules/ai/task-plan-mutation.adapter';
import { DesktopRoutineAICommandAdapter } from '../modules/ai/routine-command.adapter';
import { DesktopPlannerAIReadAdapter } from '../modules/ai/planner-read.adapter';
import { DesktopNotificationAIReadAdapter } from '../modules/ai/notification-read.adapter';
import { DesktopSelectedEntityContextReadAdapter } from '../modules/ai/selected-entity-context-read.adapter';
import { bindLocalLabelReadPort } from '../modules/ai/label-read.adapter';
import { bindLocalAgentArchiveReadPort } from '../modules/ai/agent-archive-read.adapter';

export interface ComposeAIElectronDependencies {
  readonly pluginTools?: import('../plugins/plugin-tool-registry').PluginToolRegistry;
  /** Profile-owned Markdown context root; when present its tools join the single MCP server. */
  readonly contextRoot?: string;
  readonly readableDatasets?: () => readonly string[];
  readonly db: IElectronDatabase;
  readonly knowledgeNotePersistence: IKnowledgeNotePersistencePort;
  readonly knowledgeNoteWrite: IKnowledgeNoteWritePort;
  readonly knowledgeSourcePort: IKnowledgeSourcePort;
  readonly analyticsReadPort: IAnalyticsReadPort;
  readonly goalApplicationPort: GoalApplicationPort;
  readonly taskApplicationPort: TaskApplicationPort;
  readonly goalKnowledgeService: Pick<GoalKnowledgeService, 'link'>;
  readonly knowledgeDocumentRefResolver: KnowledgeDocumentRefResolver;
  readonly labelService: LabelService;
  readonly relationService: Pick<RelationService, 'forward' | 'reverse'>;
  readonly routineCommandPort: RoutineCoachCommandPort;
  /** Schedule-owned Calendar Event read seam for Planner projections. */
  readonly scheduleEventApi: ScheduleEventApplicationPort;
  /** Notification-owned Fact/Inbox seam for AI reads and typed actions. */
  readonly notificationInbox: NotificationInboxPort;
  readonly userTimeContextPort: UserTimeContextPort;
  readonly mastraStorage: MastraStorageConfig;
  readonly localAgent: {
    cwd: string;
    isActive: () => boolean;
    /** 0600 discovery file for the Profile-local external MCP endpoint. */
    discoveryPath?: string;
    /** Process-owned renderer push; content-only catalog changes. */
    onSnapshotChange?: (change: LocalAgentSnapshotChange) => void;
  };
  readonly panelBridge?: IDesktopNativePanelBridge;
}

/**
 * Composes the AI Electron module handle from the desktop runtime's database.
 */
export interface ComposedAIElectron {
  readonly module: AIElectronModuleDef;
  /** AI-owned Conversation shell portability capability for host registration. */
  readonly portableCapability: AIModuleInstance['portableCapability'];
  /** Shared with the plugin runtime for dataset-scoped context tools. */
  readonly contextService?: PlatformContextService;
}

export function composeAI(dependencies: ComposeAIElectronDependencies): ComposedAIElectron {
  const contextService = dependencies.contextRoot
    ? new MarkdownContextService(
        dependencies.contextRoot,
        pathToFileURL(join(dependencies.contextRoot, 'context-index.db')).href,
      )
    : undefined;
  const readableDatasets = dependencies.readableDatasets ?? (() => []);
  const {
    conversationRepository,
    providerConfigRepository,
    providerSecretVault,
    agentInstanceRepository,
    knowledgeIndexRepository,
    executionRecordPort,
    conversationAttentionPort,
    providerOnboardingSessionRepository,
    providerOnboardingCommitPort,
  } = createAIPowerSyncRepositories(dependencies.db);
  const contextAssembler = new AIContextAssembler(dependencies.userTimeContextPort);
  const goalPlanMutationPort = new DesktopGoalPlanMutationAdapter(
    dependencies.goalApplicationPort,
    dependencies.taskApplicationPort,
    dependencies.labelService,
    dependencies.knowledgeNotePersistence,
    dependencies.knowledgeDocumentRefResolver,
    dependencies.goalKnowledgeService,
  );
  const taskPlanMutationAdapter = new DesktopTaskPlanMutationAdapter(
    dependencies.taskApplicationPort,
    dependencies.labelService,
  );
  const agentRegistry = new AgentInstanceRegistry(agentInstanceRepository, 'desktop');
  const agentArchiveRead = new AgentInstanceReadService(agentInstanceRepository);
  let mastraRuntime: MastraAIRuntime | undefined;
  try {
    mastraRuntime = new MastraAIRuntime({
      permissions: new PermissionLocalRepository(dependencies.db),
      storage: createMastraStorage(dependencies.mastraStorage),
      agentRegistry,
      modelResolver: new MastraModelResolver(
        providerConfigRepository,
        providerSecretVault,
        undefined,
        { agentRegistry },
      ),
      conversationShellSource: new ConversationShellSource(conversationRepository),
      conversationActivity: conversationRepository,
      goalPlanMutationPort,
      goalSurfaceLeaseRepository: new AiGoalSurfaceLeasePowerSyncRepository(dependencies.db),
      taskPlanMutationPort: taskPlanMutationAdapter,
      knowledgeCaptureMutationPort: new KnowledgeCapturePersistenceAdapter(
        dependencies.knowledgeNotePersistence,
      ),
      knowledgeSourcePort: dependencies.knowledgeSourcePort,
      webResearchPort: new ProviderWebResearchAdapter(
        providerConfigRepository,
        providerSecretVault,
      ),
      executionRecordPort,
      usageReadPort: executionRecordPort,
      routineCommandPort: new DesktopRoutineAICommandAdapter(dependencies.routineCommandPort),
      plannerReadPort: new DesktopPlannerAIReadAdapter(
        dependencies.scheduleEventApi,
        dependencies.taskApplicationPort,
        dependencies.userTimeContextPort,
      ),
      notificationReadPort: new DesktopNotificationAIReadAdapter(dependencies.notificationInbox),
      selectedEntityContextReadPort: new DesktopSelectedEntityContextReadAdapter(
        dependencies.goalApplicationPort,
        dependencies.taskApplicationPort,
      ),
      analyticsReadPort: dependencies.analyticsReadPort,
      contextAssembler,
    });
  } catch {
    // Optional builtin storage may be unavailable. IPC reports this runtime as
    // unavailable while provider settings and local Agents remain usable.
  }
  const localStore = new LocalAgentRepository(dependencies.db);
  const localMcpClients = new LocalMcpClientRepository(dependencies.db);
  const localAgentRuntime = new LocalAgentRuntime({
    store: localStore,
    bridge: createDesktopLocalAgentTools(
      dependencies.db,
      localStore,
      dependencies.localAgent.isActive,
      dependencies.userTimeContextPort,
      dependencies.knowledgeSourcePort,
      dependencies.panelBridge,
      {
        clients: localMcpClients,
        discoveryPath: dependencies.localAgent.discoveryPath,
      },
      {
        pluginTools: dependencies.pluginTools,
        ...(contextService ? { context: { service: contextService, readableDatasets } } : {}),
        notifications: dependencies.notificationInbox,
        schedules: dependencies.scheduleEventApi,
        labels: bindLocalLabelReadPort(dependencies.labelService),
        agents: bindLocalAgentArchiveReadPort(agentArchiveRead),
        relations: {
          service: dependencies.relationService,
          knowledge: dependencies.knowledgeDocumentRefResolver,
        },
        knowledgeNotes: dependencies.knowledgeNotePersistence,
        knowledgeNoteWrites: dependencies.knowledgeNoteWrite,
      },
    ),
    ...dependencies.localAgent,
  });

  const instance = createAIModule({
    agentInstanceRepository,
    localAgentRuntime,
    conversationTitleGenerator:
      dependencies.conversationTitleGenerator ??
      ((identityId, input) => localAgentRuntime.generateConversationTitle(identityId, input)),
    conversationRepository,
    providerConfigRepository,
    providerSecretVault,
    providerOnboardingSessionRepository,
    providerOnboardingCommitPort,
    mastraRuntime,
    workflowRuntime: mastraRuntime,
    knowledgeIndexRepository,
    executionRecordPort,
    conversationAttentionPort,
    evaluationReportPort: new AIEvaluationReportFileAdapter(),
    knowledgeNotePersistence: dependencies.knowledgeNotePersistence,
    knowledgeSourcePort: dependencies.knowledgeSourcePort,
    analyticsReadPort: dependencies.analyticsReadPort,
  });

  const module = createAIElectronModule({ instance });
  if (!contextService) {
    return { module, portableCapability: instance.portableCapability };
  }
  // The context index owns a libsql handle; closing it with the module avoids
  // leaking one writer per Profile switch.
  const destroy = module.destroy;
  return {
    module: {
      ...module,
      async destroy() {
        await destroy?.call(module);
        contextService.close();
      },
    },
    portableCapability: instance.portableCapability,
    contextService,
  };
}
