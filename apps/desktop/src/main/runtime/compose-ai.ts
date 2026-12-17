/**
 * AI Electron composition root — desktop lane host runtime.
 * AI Electron 组合根 —— desktop lane 宿主运行时。
 *
 * This is the desktop-lane composition root for AI. The desktop main runtime
 * owns the per-profile PowerSync database (IElectronDatabase), so it selects the
 * PowerSync persistence adapters, builds the BYOA runtime, wires the host-owned
 * knowledge persistence/source and analytics read ports plus canonical Goal/Task
 * workflow mutation ports, assembles the transport-neutral
 * `AIModuleInstance`, and turns it into an already-bound `IElectronModule`-
 * compatible handle via `createAIElectronModule`. Stream/session handling stays
 * in the Electron transport file.
 *
 * ADR-120: BYOA owns built-in conversations and workflows; local Agents are optional. The Python AIService adapters and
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
  AgentInstanceReadService,
  createAIModule,
  createAIPowerSyncRepositories,
  MarkdownContextService,
  LocalAgentRuntime,
  LocalAgentRepository,
  LocalMcpClientRepository,
  AgentInstanceRegistry,
  type LocalAgentSnapshotChange,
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
import { bindLocalLabelReadPort } from '../modules/ai/label-read.adapter';
import { bindLocalAgentArchiveReadPort } from '../modules/ai/agent-archive-read.adapter';
import type { ComposedMemory } from './compose-memory';

export interface ComposeAIElectronDependencies {
  readonly bindKnowledgeNote?: import('../modules/relation/bind-goal-knowledge-note').BindGoalKnowledgeNoteService;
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
  readonly relationService: Pick<RelationService, 'forward' | 'reverse' | 'add' | 'removeExact'>;
  readonly routineCommandPort: RoutineCoachCommandPort;
  /** Schedule-owned Calendar Event read seam for Planner projections. */
  readonly scheduleEventApi: ScheduleEventApplicationPort;
  /** Notification-owned Fact/Inbox seam for AI reads and typed actions. */
  readonly notificationInbox: NotificationInboxPort;
  readonly userTimeContextPort: UserTimeContextPort;
  readonly localAgent: {
    cwd: string;
    isActive: () => boolean;
    /** 0600 discovery file for the Profile-local external MCP endpoint. */
    discoveryPath?: string;
    /** Process-owned renderer push; content-only catalog changes. */
    onSnapshotChange?: (change: LocalAgentSnapshotChange) => void;
  };
  readonly panelBridge?: IDesktopNativePanelBridge;
  /** Profile-scoped memory composition (M11); absent keeps legacy chat only. */
  readonly memory?: ComposedMemory;
  /**
   * External memory service settings port (#1673, M19). Absent keeps the
   * settings channel registered but failing closed as unavailable, so the
   * existing memory surface keeps working.
   */
  readonly memoryServices?: {
    readonly port: import('@memoflow/ai/electron').MemoryServiceSettingsPort;
    readonly profileId: () => string | null;
  };
}

/**
 * Composes the AI Electron module handle from the desktop runtime's database.
 */
export interface ComposedAIElectron {
  readonly idleForMaintenance: () => boolean;
  readonly module: AIElectronModuleDef;
  readonly releaseVaultIndex: (owner: string, bindingId: string) => Promise<void>;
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
  const agentRegistry = new AgentInstanceRegistry(agentInstanceRepository, 'desktop');
  const agentArchiveRead = new AgentInstanceReadService(agentInstanceRepository);
  const localStore = new LocalAgentRepository(dependencies.db);
  const memory = dependencies.memory;
  // BYOA turn scope: the native connection must belong to exactly one
  // enabled registered Agent instance in this Profile. Ambiguity fails
  // closed instead of delivering selected memory to the wrong instance.
  const resolveMemoryScope = memory
    ? async (identityId: string, connectionId: string) => {
        if (identityId !== memory.identityId || !dependencies.localAgent.isActive()) {
          return undefined;
        }
        const snapshot = await agentRegistry.list(identityId);
        const instanceIds = new Set<string>();
        for (const instance of snapshot.instances) {
          if (!instance.enabled) continue;
          if (
            instance.legacyConnectionId === connectionId ||
            snapshot.bindings.some(
              (binding) =>
                binding.instanceId === instance.instanceId && binding.connectionId === connectionId,
            )
          ) {
            instanceIds.add(instance.instanceId);
          }
        }
        if (instanceIds.size !== 1) return undefined;
        return { profileId: memory.profileId, agentInstanceId: [...instanceIds][0]! };
      }
    : undefined;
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
        bindKnowledgeNote: dependencies.bindKnowledgeNote,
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
        knowledgeNoteWrites: dependencies.knowledgeNoteWrite,
      },
    ),
    ...dependencies.localAgent,
    ...(memory && resolveMemoryScope ? { memoryTurn: memory.service, resolveMemoryScope } : {}),
    // A user-added ACP Agent's credential is resolved here, at the spawn edge,
    // from the same host vault HTTP Providers use. Plaintext never leaves it.
    resolveCredential: async (identityId, credentialRef) => {
      try {
        const resolved = await providerSecretVault.resolve({
          identityId,
          credentialRef: credentialRef as Parameters<
            typeof providerSecretVault.resolve
          >[0]['credentialRef'],
        });
        return resolved.value.trim() ? resolved.value : null;
      } catch {
        return null;
      }
    },
  });

  const instance = createAIModule({
    agentInstanceRepository,
    localAgentRuntime,
    conversationTitleGenerator: (identityId, input) =>
      localAgentRuntime.generateConversationTitle(identityId, input),
    conversationRepository,
    providerConfigRepository,
    providerSecretVault,
    providerOnboardingSessionRepository,
    providerOnboardingCommitPort,
    knowledgeIndexRepository,
    executionRecordPort,
    conversationAttentionPort,
    evaluationReportPort: new AIEvaluationReportFileAdapter(),
    knowledgeNotePersistence: dependencies.knowledgeNotePersistence,
    knowledgeSourcePort: dependencies.knowledgeSourcePort,
    analyticsReadPort: dependencies.analyticsReadPort,
  });

  const module = createAIElectronModule({
    instance,
    ...(memory
      ? {
          memory: {
            service: memory.service,
            profileId: () => (dependencies.localAgent.isActive() ? memory.profileId : null),
            ...(dependencies.memoryServices ? { services: dependencies.memoryServices } : {}),
          },
        }
      : {}),
  });
  const releaseVaultIndex = (owner: string, bindingId: string) =>
    knowledgeIndexRepository.removeByBinding(owner, bindingId);
  const idleForMaintenance = () => localAgentRuntime.isIdleForMaintenance();
  if (!contextService && !memory) {
    return {
      idleForMaintenance,
      module,
      releaseVaultIndex,
      portableCapability: instance.portableCapability,
    };
  }
  // The context index owns a libsql handle; closing it with the module avoids
  // leaking one writer per Profile switch. Memory disposal runs after the
  // transport aborts in-flight calls, so a committed confirm still reports
  // its real outcome instead of being cut off mid-flight.
  const destroy = module.destroy;
  return {
    module: {
      ...module,
      async destroy() {
        try {
          await destroy?.call(module);
        } finally {
          await memory?.dispose();
          await contextService?.close();
        }
      },
    },
    portableCapability: instance.portableCapability,
    releaseVaultIndex,
    idleForMaintenance,
    ...(contextService ? { contextService } : {}),
  };
}
