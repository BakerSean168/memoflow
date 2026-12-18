import type { KnowledgeContextSource } from '@memoflow/ai-contracts';
import type { GoalNativeDraftState } from '@memoflow/goal-client';
export interface GoalAIEditSurface {
  openCreate(): Promise<GoalNativeEditSession>;
  openExisting(id: string): Promise<GoalNativeEditSession>;
  locate(): GoalNativeEditSession | null;
  isAvailable(): boolean;
  openControlledCreate(ownerId: string): Promise<GoalNativeEditSession>;
  /** Explicit restart intent may reclaim this exact mounted user draft without reopening it. */
  reclaimControlledCreate(
    ownerId: string,
    session: GoalNativeEditSession,
    snapshot: GoalNativeDraftState,
  ): GoalNativeEditSession;
  openControlled(
    ownerId: string,
    options?: { mode?: 'create' | 'edit'; goalId?: string },
  ): Promise<GoalNativeEditSession>;
  getControlledSession(ownerId: string): GoalNativeEditSession | null;
  releaseControlledSession(ownerId: string): void;
}

import type { GoalClientDTO } from '@memoflow/goal-contracts';
import type { TaskPlanClientDTO } from '@memoflow/task-contracts';
import type { GoalNativeEditSession } from '@memoflow/goal-client';
import type { Component, InjectionKey, Ref } from 'vue';
import type { PlatformLabelCatalog, PlatformRendererHost } from '@memoflow/ui-host-contracts';
import type { RouteLocationNormalized } from 'vue-router';
import type {
  AIClientPort,
  AssistantRuntimeClient,
  WorkflowRuntimeClient,
  RuntimeUsageClient,
  AgentRegistryClient,
  AgentToolsClient,
  LocalAgentClient,
  WorkspaceEventStreamOptions,
} from '@memoflow/ai-client';
import type { AIRuntimeSurface } from '@memoflow/ai-contracts';
import type { GoalClientPort } from '@memoflow/goal-client';
import type { TaskClientPort } from '@memoflow/task-client';
import type { RepositoryClientPort } from '@memoflow/repository-client';
import type { LabelClientDTO } from '@memoflow/label-contracts';
import type { TaskNativeEditSession } from './host-ports/task-session';

/**
 * Narrow Goal command seam consumed by the AI review coordinators (#1677).
 *
 * `Pick` from the Goal client port keeps ai-ui off the full cross-domain client
 * surface while the runtime object stays the host's single Goal service.
 */
export type AiGoalServicePort = Pick<GoalClientPort, 'getGoalAggregateView'>;

/** Narrow Task command seam consumed by the AI review coordinators (#1677). */
export type AiTaskServicePort = Pick<TaskClientPort, 'getPlan'>;

/** Narrow local Vault seam consumed when AI saves a chat message as a note (#1677). */
export type AiRepositoryServicePort = Pick<
  RepositoryClientPort,
  'getLocalVaultBinding' | 'writeLocalVaultNote'
>;

export type IAIClient = AIClientPort;
export type IWorkflowRuntimeService = WorkflowRuntimeClient;
export type ComposerDensity = 'comfortable' | 'compact' | 'icon';
/**
 * AI renderer dependencies supplied by the application composition root.
 *
 * Platform capabilities come from {@link PlatformRendererHost}; this port only
 * declares the AI slots.
 */
export interface AiUiHost extends PlatformRendererHost {
  AddProviderInstanceDialog: Component;
  useGoalNativeSurface: () => GoalAIEditSurface;
  useKnowledgeContextNotes: () => {
    notes: Ref<
      Array<{
        id: string;
        title: string;
        path: string;
        updatedAt: number;
        source: KnowledgeContextSource;
      }>
    >;
    isLoading: Ref<boolean>;
    error: Ref<string | null>;
    search(query: string | null): void;
    cancel(): void;
  };
  useReferenceableKnowledgeNotes: () => {
    notes: Ref<
      Array<{
        documentId: string;
        knowledgeSpaceId: string;
        title: string;
        path: string;
        updatedAt: number;
      }>
    >;
    load(options?: { query?: string; limit?: number }): Promise<void>;
    cancel(): void;
  };
  useRecentKnowledgeNotes: () => {
    notes: Ref<
      Array<{
        id: string;
        title: string;
        path: string;
        knowledgeDocumentId: string | null;
        updatedAt: number;
        source: 'projection' | 'local-vault';
      }>
    >;
    load(limit?: number): Promise<void>;
    emailVerificationRequired: Ref<boolean>;
    errorMessageKey: Ref<string | null>;
  };
  useTask: () => {
    templates: Ref<TaskPlanClientDTO[] | null>;
    fetchTemplates(query: { page: number; limit: number }): Promise<unknown>;
  };
  useGoal: () => { goals: Ref<GoalClientDTO[]>; fetchGoals(): Promise<unknown> };
  AI_CLIENT_KEY: InjectionKey<AIClientPort>;
  AI_ASSISTANT_RUNTIME_KEY: InjectionKey<AssistantRuntimeClient>;
  AI_WORKFLOW_RUNTIME_KEY: InjectionKey<WorkflowRuntimeClient>;
  AI_RUNTIME_USAGE_KEY: InjectionKey<RuntimeUsageClient>;
  AI_AGENT_REGISTRY_KEY: InjectionKey<AgentRegistryClient>;
  AI_AGENT_TOOLS_KEY?: InjectionKey<AgentToolsClient>;
  AI_LOCAL_AGENT_KEY: InjectionKey<LocalAgentClient>;
  AI_CONFIGURATION_REVISION_KEY: InjectionKey<Ref<number>>;
  ASSISTANT_SURFACE_KEY: InjectionKey<AIRuntimeSurface>;
  GOAL_SERVICE_KEY: InjectionKey<AiGoalServicePort>;
  TASK_SERVICE_KEY: InjectionKey<AiTaskServicePort>;
  REPOSITORY_SERVICE_KEY: InjectionKey<AiRepositoryServicePort>;
  COMPOSER_TEXTAREA_MAX_PX: number;
  useLabelCatalog(): PlatformLabelCatalog & {
    labels: Ref<LabelClientDTO[]>;
    existingNames(
      names: readonly string[],
    ): Promise<Array<{ name: string; label: LabelClientDTO | null }>>;
  };
  useTaskNativeSurface(): {
    openCreate(): Promise<TaskNativeEditSession>;
    locate(): TaskNativeEditSession | null;
  };
  useAppShellStore(): {
    rightPanelOpen: boolean;
    panelSurface: string;
    activeTab:
      | {
          module: 'goal' | 'task' | 'note' | 'schedule' | 'routine' | 'notification';
          route: string;
          title: string;
          /** Module-owned title key; resolve against the live locale when present. */
          titleKey?: string;
        }
      | null
      | undefined;
    openTab(input: { module: 'goal'; route: string; title: string; intent: 'deeplink' }): unknown;
  };
  canLeaveBusinessSurface(
    t?: (key: string) => string,
    to?: RouteLocationNormalized,
  ): Promise<boolean>;
  renderSafeMarkdown(source: string): string;
  semanticElevationClass(value: 'inset' | 'raised' | 'floating' | 'floating-interactive'): string;
  semanticToneStatusClass(
    value: 'primary' | 'info' | 'success' | 'warning' | 'destructive' | 'muted',
  ): string;
  subscribeWorkspaceEvents(
    runtime: Pick<WorkflowRuntimeClient, 'streamWorkspaceEvents'>,
    options: WorkspaceEventStreamOptions,
  ): Promise<void>;
  resetWorkspaceEvents(runtime: Pick<WorkflowRuntimeClient, 'streamWorkspaceEvents'>): void;
}
export let aiUiHost: AiUiHost;

export let AI_AGENT_REGISTRY_KEY: AiUiHost['AI_AGENT_REGISTRY_KEY'];
export let AI_AGENT_TOOLS_KEY: AiUiHost['AI_AGENT_TOOLS_KEY'];
export let AI_ASSISTANT_RUNTIME_KEY: AiUiHost['AI_ASSISTANT_RUNTIME_KEY'];
export let AI_CLIENT_KEY: AiUiHost['AI_CLIENT_KEY'];
export let AI_CONFIGURATION_REVISION_KEY: AiUiHost['AI_CONFIGURATION_REVISION_KEY'];
export let AI_LOCAL_AGENT_KEY: AiUiHost['AI_LOCAL_AGENT_KEY'];
export let AI_RUNTIME_USAGE_KEY: AiUiHost['AI_RUNTIME_USAGE_KEY'];
export let AI_WORKFLOW_RUNTIME_KEY: AiUiHost['AI_WORKFLOW_RUNTIME_KEY'];
export let ASSISTANT_SURFACE_KEY: AiUiHost['ASSISTANT_SURFACE_KEY'];
export let COMPOSER_TEXTAREA_MAX_PX: AiUiHost['COMPOSER_TEXTAREA_MAX_PX'];
export let GOAL_SERVICE_KEY: AiUiHost['GOAL_SERVICE_KEY'];
export let REPOSITORY_SERVICE_KEY: AiUiHost['REPOSITORY_SERVICE_KEY'];
export let TASK_SERVICE_KEY: AiUiHost['TASK_SERVICE_KEY'];
export function bindAiUiHost(host: AiUiHost): void {
  aiUiHost = host;
  AI_AGENT_REGISTRY_KEY = host.AI_AGENT_REGISTRY_KEY;
  AI_AGENT_TOOLS_KEY = host.AI_AGENT_TOOLS_KEY;
  AI_ASSISTANT_RUNTIME_KEY = host.AI_ASSISTANT_RUNTIME_KEY;
  AI_CLIENT_KEY = host.AI_CLIENT_KEY;
  AI_CONFIGURATION_REVISION_KEY = host.AI_CONFIGURATION_REVISION_KEY;
  AI_LOCAL_AGENT_KEY = host.AI_LOCAL_AGENT_KEY;
  AI_RUNTIME_USAGE_KEY = host.AI_RUNTIME_USAGE_KEY;
  AI_WORKFLOW_RUNTIME_KEY = host.AI_WORKFLOW_RUNTIME_KEY;
  ASSISTANT_SURFACE_KEY = host.ASSISTANT_SURFACE_KEY;
  COMPOSER_TEXTAREA_MAX_PX = host.COMPOSER_TEXTAREA_MAX_PX;
  GOAL_SERVICE_KEY = host.GOAL_SERVICE_KEY;
  REPOSITORY_SERVICE_KEY = host.REPOSITORY_SERVICE_KEY;
  TASK_SERVICE_KEY = host.TASK_SERVICE_KEY;
}
