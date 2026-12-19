import type { T3Client } from '@memoflow/ai-client';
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
import { inject } from 'vue';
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
/**
 * Scoped injection key for the AI renderer host (#1677 决策 2).
 *
 * The host is provided once by the renderer composition root (`app-vue`) and
 * resolved through Vue's provide/inject tree. No module-level mutable singleton
 * is bound any more, so multiple renderer instances and unit tests each own
 * an isolated host.
 */
export const AI_UI_HOST_KEY: InjectionKey<AiUiHost> = Symbol('AiUiHost');

/** Resolve the provided AI host; throws when mounted outside the composition root. */
export function useAiUiHost(): AiUiHost {
  const host = inject(AI_UI_HOST_KEY, null);
  if (!host) {
    throw new Error(
      'AiUiHost is not provided. Provide it via AI_UI_HOST_KEY in the renderer composition root.',
    );
  }
  return host;
}

export const T3_CLIENT_KEY: InjectionKey<Readonly<Ref<T3Client | null>>> = Symbol('T3Client');
