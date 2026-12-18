import { installAiUiHost } from '@ai-ui-test-host/di/ai-ui-host';
installAiUiHost();
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ok } from '@memoflow/transport-contracts/result';
import { createNativeAgentFlowFixture } from '@memoflow/ai/testing';
import {
  createAgentRegistryIpcClient,
  createAssistantRuntimeIpcClient,
  createLocalAgentIpcClient,
} from '@memoflow/ai-client';
import { flushPromises, shallowMount } from '@vue/test-utils';
import { createPinia } from 'pinia';
import { createI18n } from 'vue-i18n';
import { createMemoryHistory, createRouter } from 'vue-router';
import { defineComponent, h, nextTick, ref } from 'vue';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { AgentInstanceSchema } from '@memoflow/ai-contracts';
import type {
  AIProviderConfigClientDTO,
  AIWorkflowRunView,
  AssistantRuntimeChoice,
  AssistantRuntimeEvent,
} from '@memoflow/ai-contracts';
import AIChatView from '../views/AIChatView.vue';
import enAI from '@ai-ui-test-host/locales/en-US/aiAssistant';
import enErrors from '@ai-ui-test-host/locales/en-US/errors';
import { SERVER_STATE_IDENTITY_SCOPE_KEY } from '@ai-ui-test-host/platform/server-state';
import type { UseAIChatSessionOptions } from './useAIChatSession';
import { useAppShellStore } from '@ai-ui-test-host/layouts/shell/useAppShellStore';
import {
  AI_CONFIGURATION_REVISION_KEY,
  AI_AGENT_REGISTRY_KEY,
  AI_LOCAL_AGENT_KEY,
  AI_ASSISTANT_RUNTIME_KEY,
  AI_RUNTIME_USAGE_KEY,
  AI_WORKFLOW_RUNTIME_KEY,
  ASSISTANT_SURFACE_KEY,
} from '@ai-ui-test-host/di/keys';

const fixture = await vi.hoisted(async () => {
  const { ref, computed } = await import('vue');
  const goalRun = ref<AIWorkflowRunView | null>(null);
  const taskRun = ref<AIWorkflowRunView | null>(null);
  const knowledgeRun = ref<AIWorkflowRunView | null>(null);
  const openGoal = vi.fn();
  const openTask = vi.fn();
  const openKnowledge = vi.fn();
  const session = {
    runtimeChoice: ref<AssistantRuntimeChoice>({ runtimeKind: 'builtin' }),
    historyIncomplete: ref(false),
    chatMessage: ref(''),
    chatTimeline: ref([]),
    chatLoading: ref(false),
    attachmentIntakePending: ref(false),
    chatConversationId: ref<string | null>(null),
    conversationTitle: ref(''),
    conversationList: ref([]),
    syncConversationSummary: vi.fn(),
    conversationListLoading: ref(false),
    lastActiveConversationId: ref(''),
    messagesViewport: ref(null),
    setSurfaceContextEntity: vi.fn(),
    abortActiveStream: vi.fn(),
    prepareWorkflowTurn: vi.fn(),
    // Match the real session contract even when a pending component event outlives teardown.
    // The native integration tests still require real turn/start receipts.
    handleSendChat: vi.fn(async () => {}),
    stopGenerating: vi.fn(),
    scrollMessagesToBottom: vi.fn(),
    selectConversation: vi.fn(async (item: { id: string }) => {
      session.chatConversationId.value = item.id;
    }),
    startNewConversation: vi.fn(() => {
      session.chatConversationId.value = null;
    }),
    resetChatSession: vi.fn((mode: string, getDefaultName: (mode: string) => string) => {
      session.chatMessage.value = '';
      session.chatConversationId.value = null;
      session.conversationTitle.value = getDefaultName(mode);
    }),
    loadConversationList: vi.fn(),
    deleteConversation: vi.fn(async () => true),
  };
  return {
    realSession: false,
    confirm: vi.fn<(options: Record<string, unknown>) => Promise<boolean>>(),
    service: {} as import('./types').AIChatService,
    nativeRunSettled: vi.fn<(connectionId: string) => void>(),
    getRun: vi.fn(),
    listMessages: vi.fn(async (conversationId: string) => ({
      conversationId,
      messages: [],
      incomplete: false,
    })),
    providers: ref<AIProviderConfigClientDTO[]>([]),
    invalidateConfiguration: vi.fn(),
    loadProviders: vi.fn(async () => undefined),
    session,
    openGoal,
    openTask,
    openKnowledge,
    goal: {
      goalWorkflowRun: goalRun,
      goalWorkflowStage: ref('collect'),
      goalAgentResuming: ref(false),
      goalAgentLoading: ref(false),
      goalAgentWaitingForClarification: ref(false),
      goalAgentWaitingForApproval: ref(false),
      goalSurfaceConflict: ref(false),
      goalRestartPending: ref(false),
      goalSurfaceControlLost: ref(false),
      goalSurfaceReady: ref(false),
      goalManualHandoff: ref(false),
      continueGoalSurfaceControl: vi.fn(),
      handoffGoalNativeReview: vi.fn(),
      cancelGoalAgentRun: vi.fn(),
      confirmGoalAgentRun: vi.fn(),
      startGoalAgentRun: vi.fn(),
      goalOwnerAttemptPending: ref(false),
      clarificationAnswers: ref([]),
      editableTasks: ref([]),
      editableKnowledge: ref([]),
      automatedGoalId: computed(() =>
        goalRun.value?.kind === 'goal.create'
          ? (goalRun.value.result?.referenceMap.goal ?? null)
          : null,
      ),
      projectRun: vi.fn(async (run: AIWorkflowRunView) => {
        goalRun.value = run;
      }),
      resetGoalArtifacts: vi.fn(() => {
        goalRun.value = null;
      }),
      openGoalNativeReview: openGoal,
    },
    task: {
      taskWorkflowRun: taskRun,
      taskAgentResuming: ref(false),
      taskAgentWaitingForClarification: ref(false),
      taskOwnerAttemptPending: ref(false),
      projectRun: vi.fn(async (run: AIWorkflowRunView) => {
        taskRun.value = run;
      }),
      resetTaskWorkflowLocalState: vi.fn(() => {
        taskRun.value = null;
      }),
      openTaskNativeReview: openTask,
    },
    knowledge: {
      knowledgeCaptureRun: knowledgeRun,
      knowledgeCaptureResuming: ref(false),
      knowledgeCaptureWaitingForClarification: ref(false),
      projectRun: vi.fn(async (run: AIWorkflowRunView) => {
        knowledgeRun.value = run;
      }),
      resetKnowledgeCaptureLocalState: vi.fn(() => {
        knowledgeRun.value = null;
      }),
      openKnowledgeNativeReview: openKnowledge,
    },
  };
});

// The native flow uses a synthetic RPC transport, so OS executable/auth checks must
// use the same isolated environment. Unknown still requires the full driver probe;
// otherwise a queued refresh can overwrite its ready result with host login state.
vi.mock('../../../ai/src/server/local-agent/snapshot-cheap-check', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('../../../ai/src/server/local-agent/snapshot-cheap-check')
    >();
  return { ...actual, cheapVerdict: vi.fn(async () => ({ kind: 'unknown' as const })) };
});

vi.mock('./useAI', async () => {
  const { ref } = await import('vue');
  return {
    useAI: () => ({
      service: fixture.service,
      providers: fixture.providers,
      isLoadingProviders: ref(false),
      invalidateConfiguration: fixture.invalidateConfiguration,
      loadProviders: fixture.loadProviders,
      refreshProviderModels: vi.fn(async (providerId: string) => ({
        providerId,
        models: fixture.providers.value
          .filter((provider) => String(provider.id) === providerId && provider.defaultModel)
          .map((provider) => ({
            id: provider.defaultModel,
            name: provider.defaultModel,
          })),
        fetchedAt: Date.now(),
      })),
    }),
  };
});
vi.mock('@memoflow/goal-ui', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@memoflow/goal-ui')>();
  const { ref } = await import('vue');
  return {
    ...actual,
    useGoal: () => ({ goals: ref([]), fetchGoals: vi.fn(async () => undefined) }),
  };
});
vi.mock('@memoflow/task-ui/composables/useTask', async () => {
  const { ref } = await import('vue');
  return { useTask: () => ({ templates: ref([]), fetchTemplates: vi.fn(async () => undefined) }) };
});
vi.mock('@memoflow/repository-ui', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const { ref } = await import('vue');
  return {
    ...actual,
    useRecentKnowledgeNotes: () => ({ notes: ref([]), load: vi.fn(async () => undefined) }),
    useKnowledgeContextNotes: () => ({
      notes: ref([]),
      isLoading: ref(false),
      error: ref(null),
      search: vi.fn(),
      cancel: vi.fn(),
    }),
    useReferenceableKnowledgeNotes: () => ({
      notes: ref([]),
      load: vi.fn(async () => undefined),
      cancel: vi.fn(),
    }),
  };
});
vi.mock('@ai-ui-test-host/shared/utils/useStrictInject', async (original) => {
  const actual = await original<typeof import('@ai-ui-test-host/shared/utils/useStrictInject')>();
  return {
    useStrictInject: (...args: Parameters<typeof actual.useStrictInject>) =>
      fixture.realSession
        ? actual.useStrictInject(...args)
        : { get: fixture.getRun, listMessages: fixture.listMessages },
  };
});
vi.mock('@memoflow/ui-vue-shadcn', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@memoflow/ui-vue-shadcn')>();
  return {
    ...actual,
    useConfirm: (options: Record<string, unknown>) => fixture.confirm(options),
  };
});
vi.mock('./useAIChatSession', async (original) => {
  const actual = await original<typeof import('./useAIChatSession')>();
  return {
    useAIChatSession: (options: UseAIChatSessionOptions) => {
      if (fixture.realSession) return actual.useAIChatSession(options);
      fixture.nativeRunSettled.mockImplementation(options.onNativeRunSettled ?? (() => {}));
      return fixture.session;
    },
  };
});
vi.mock('./useAIGoalWorkflow', () => ({
  useAIGoalWorkflow: () => fixture.goal,
}));
vi.mock('./useAITaskWorkflow', () => ({
  useAITaskWorkflow: () => fixture.task,
}));
vi.mock('./useAIKnowledgeCapture', () => ({
  useAIKnowledgeCapture: () => fixture.knowledge,
}));
vi.mock('./useAIKnowledgeQaWorkflow', () => ({
  useAIKnowledgeQaWorkflow: () => ({ resetKnowledgeAnswer: vi.fn() }),
}));
vi.mock('./chatViewHelpers', async (original) => {
  const actual = await original<typeof import('./chatViewHelpers')>();
  return {
    ...actual,
    initializeChatView: vi.fn((...args: Parameters<typeof actual.initializeChatView>) =>
      fixture.realSession ? actual.initializeChatView(...args) : undefined,
    ),
  };
});

const disposeViews: Array<() => void> = [];
const initialConfirm = window.confirm;
afterEach(() => {
  disposeViews.splice(0).forEach((dispose) => dispose());
  window.confirm = initialConfirm;
});

/**
 * Issue #951: the shell owns the composer slot. The probe stands in for the real
 * footer so the view's focus contract (`composerRef.composerTextarea`) is observable.
 */
const AIFooterComposerProbe = defineComponent({
  name: 'AIFooterComposer',
  props: { modelValue: { type: String, default: '' } },
  emits: ['update:modelValue', 'send'],
  setup(_props, { expose }) {
    const composerTextarea = ref<HTMLTextAreaElement | null>(null);
    expose({ composerTextarea });
    return () =>
      h('textarea', {
        ref: composerTextarea,
        'data-testid': 'composer-probe-textarea',
      });
  },
});

interface MountViewOptions {
  /** Standalone composer preview (chat column layout is not involved). */
  composerOnly?: boolean;
  /** Shell-hosted page hides its own conversation sidebar. */
  hideConversationSidebar?: boolean;
  /** Focus layout hides the chat column, so its composer unmounts. */
  composerVisible?: boolean;
  /** Swap the auto-stub for a probe that exposes a real textarea. */
  composerProbe?: boolean;
  providerDialog?: boolean;
  attachTo?: Element;
}

async function mountView(
  extraProvide: Record<symbol, unknown> = {},
  options: MountViewOptions = {},
) {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/goals/:id', component: { template: '<div />' } }],
  });
  await router.push('/goals/current-goal');
  const pinia = createPinia();
  const wrapper = shallowMount(AIChatView, {
    attachTo: options.attachTo,
    props: {
      composerOnly: options.composerOnly ?? true,
      hideConversationSidebar: options.hideConversationSidebar ?? false,
      composerVisible: options.composerVisible ?? true,
    },
    global: {
      stubs: {
        teleport: true,
        QueuedRunsControl: false,
        ...(options.composerProbe ? { AIFooterComposer: AIFooterComposerProbe } : {}),
        ...(options.providerDialog
          ? {
              AIFooterComposer: { template: '<div><slot name="provider-options" /></div>' },
              AsyncComponentWrapper: false,
              AddProviderInstanceDialog: false,
            }
          : {}),
      },
      plugins: [
        pinia,
        router,
        createI18n({
          legacy: false,
          locale: 'en',
          messages: { en: { aiAssistant: enAI, errors: enErrors } },
          missingWarn: false,
          fallbackWarn: false,
        }),
      ],
      provide: {
        ...extraProvide,
      },
    },
  });
  disposeViews.push(() => wrapper.unmount());
  const shell = useAppShellStore(pinia);
  shell.openTab({
    module: 'goal',
    route: '/goals/current-goal',
    title: 'Current Goal',
    intent: 'deeplink',
  });
  return { wrapper, router, shell };
}

describe('AI conversation restoration and business navigation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fixture.confirm.mockReset();
    fixture.realSession = false;
    fixture.goal.goalWorkflowRun.value = null;
    fixture.task.taskWorkflowRun.value = null;
    fixture.knowledge.knowledgeCaptureRun.value = null;
    fixture.session.chatConversationId.value = null;
    fixture.session.chatMessage.value = '';
    fixture.session.runtimeChoice.value = { runtimeKind: 'builtin' };
  });

  it('hides the empty conversation heading and centers an asynchronously generated title', async () => {
    fixture.session.conversationTitle.value = '';
    const { wrapper } = await mountView({}, { composerOnly: false, hideConversationSidebar: true });
    await flushPromises();
    const heading = wrapper.get('[data-testid="chat-conversation-heading"]');
    expect(heading.text()).toBe('');
    fixture.session.conversationTitle.value = 'Plan the reading club';
    await nextTick();
    expect(heading.text()).toBe('Plan the reading club');
    expect(heading.classes()).toContain('text-center');
    fixture.session.conversationTitle.value = '';
  });

  it('does not start a Goal workflow after Stop during conversation preparation', async () => {
    let prepared!: () => void;
    fixture.session.prepareWorkflowTurn.mockReturnValue(
      new Promise((resolve) => {
        prepared = () =>
          resolve({
            conversationId: 'conv-stop',
            content: '帮我规划今年考研，目标北京大学',
          });
      }),
    );
    const { wrapper } = await mountView();
    await flushPromises();
    fixture.session.chatMessage.value = '帮我规划今年考研，目标北京大学';
    const composer = wrapper.findComponent({ name: 'AIFooterComposer' });
    composer.vm.$emit('send');
    await flushPromises();
    expect(fixture.session.prepareWorkflowTurn).toHaveBeenCalledOnce();
    wrapper.findComponent({ name: 'AIFooterComposer' }).vm.$emit('stop');
    prepared();
    await flushPromises();
    expect(
      fixture.goal.cancelGoalAgentRun.mock.calls.length +
        fixture.session.stopGenerating.mock.calls.length,
    ).toBe(1);
    expect(fixture.goal.startGoalAgentRun).not.toHaveBeenCalled();
  });

  it('resets once before awaiting the Agent Registry and preserves drafts typed during initialization', async () => {
    let releaseRegistry = () => {};
    const waitingForRegistry = new Promise<void>((resolve) => {
      releaseRegistry = resolve;
    });
    const registry = {
      list: vi.fn(() => waitingForRegistry.then(() => ({ instances: [], bindings: [] }))),
    };
    const { wrapper } = await mountView({
      [AI_AGENT_REGISTRY_KEY as symbol]: registry,
    });
    await flushPromises();
    expect(registry.list).toHaveBeenCalledOnce();
    expect(fixture.session.resetChatSession).toHaveBeenCalledOnce();
    fixture.session.chatMessage.value = 'My draft during an unfinished registry request';

    releaseRegistry();
    await flushPromises();
    expect(fixture.session.resetChatSession).toHaveBeenCalledOnce();
    expect(fixture.session.chatMessage.value).toBe(
      'My draft during an unfinished registry request',
    );
    wrapper.unmount();
  });

  it('refreshes the observed native limit once and renders it without changing draft, route or catalog', async () => {
    const native = {
      id: 'native-codex-01',
      driver: 'codex',
      name: 'Codex',
      executablePath: 'codex',
      enabled: true,
      revision: 1,
      createdAt: 1,
      updatedAt: 1,
      writeScopes: [],
    };
    const choice = {
      runtimeKind: 'local_agent' as const,
      connectionId: native.id,
      modelId: 'native-model',
    };
    const ready = {
      status: 'ready' as const,
      models: [{ id: 'native-model', name: 'Real native model' }],
      modelVisibilityContext: `mvc1:${'a'.repeat(64)}`,
    };
    const local = {
      listConnections: vi.fn(async () => [native]),
      getDefaultChoice: vi.fn(async () => choice),
      cachedCatalogConnection: vi.fn(async () => ready),
      subscribeCatalog: vi.fn(() => () => undefined),
    };
    const { wrapper } = await mountView({
      [AI_LOCAL_AGENT_KEY as symbol]: local,
    });
    await flushPromises();
    fixture.session.chatMessage.value = 'Keep the next draft';
    const readsBefore = local.cachedCatalogConnection.mock.calls.length;
    local.cachedCatalogConnection.mockResolvedValueOnce({
      ...ready,
      lastExecutionFailure: {
        code: 'LOCAL_AGENT_QUOTA_EXHAUSTED',
        modelId: 'native-model',
        occurredAt: 123,
      },
    });
    fixture.nativeRunSettled(native.id);
    await flushPromises();
    expect(local.cachedCatalogConnection).toHaveBeenCalledTimes(readsBefore + 1);
    expect(wrapper.get('[data-testid="ai-native-execution-status"]').text()).toContain(
      'insufficient quota',
    );
    expect(fixture.session.chatMessage.value).toBe('Keep the next draft');
    expect(fixture.session.runtimeChoice.value).toEqual(choice);
    expect(wrapper.vm.canSendMessage).toBe(true);
    fixture.nativeRunSettled(native.id);
    await flushPromises();
    expect(wrapper.find('[data-testid="ai-native-execution-status"]').exists()).toBe(false);
    expect(local.cachedCatalogConnection).toHaveBeenCalledTimes(readsBefore + 2);
  });

  it('applies a discovered saved native default without clearing a Composer draft or resetting twice', async () => {
    const native = {
      id: 'native-codex-01',
      driver: 'codex',
      name: 'Codex',
      executablePath: 'codex',
      enabled: true,
      revision: 1,
      createdAt: 1,
      updatedAt: 1,
      writeScopes: [],
    };
    let resolveDefault!: (choice: AssistantRuntimeChoice) => void;
    const local = {
      listConnections: vi.fn(async () => [native]),
      getDefaultChoice: vi.fn(
        () => new Promise<AssistantRuntimeChoice>((resolve) => (resolveDefault = resolve)),
      ),
      cachedCatalogConnection: vi.fn(async () => ({
        status: 'ready',
        models: [{ id: 'native-model', name: 'Real native model' }],
      })),
      subscribeCatalog: vi.fn(() => () => undefined),
    };
    const { wrapper } = await mountView({
      [AI_LOCAL_AGENT_KEY as symbol]: local,
    });
    fixture.session.chatMessage.value = 'Keep my unsent draft';
    expect(fixture.session.resetChatSession).toHaveBeenCalledOnce();

    resolveDefault({
      runtimeKind: 'local_agent',
      connectionId: native.id,
      modelId: 'native-model',
    });
    await flushPromises();
    expect(fixture.session.runtimeChoice.value).toEqual({
      runtimeKind: 'local_agent',
      connectionId: native.id,
      modelId: 'native-model',
    });
    expect(fixture.session.chatMessage.value).toBe('Keep my unsent draft');
    expect(fixture.session.resetChatSession).toHaveBeenCalledOnce();
    expect(local.cachedCatalogConnection).toHaveBeenCalledWith(native.id);
    expect(wrapper.vm.canSendMessage).toBe(true);
  });

  it.each(['supervised', 'auto-approve'] as const)(
    'seeds %s from the instance and restores a saved session choice first',
    async (nativePermissionMode) => {
      const instance = AgentInstanceSchema.parse({
        instanceId: 'codex',
        driver: 'codex' as const,
        name: 'Codex',
        enabled: true,
        revision: 1,
        createdAt: 1,
        updatedAt: 1,
        legacyConnectionId: 'native-seed',
        nativeConfig: { nativePermissionMode },
        accentColor: '#123456',
      });
      const local = {
        listConnections: vi.fn(async () => [
          {
            ...instance,
            nativePermissionMode,
            id: 'native-seed',
            executablePath: 'codex',
            writeScopes: [],
          },
        ]),
        getDefaultChoice: vi.fn(async () => ({
          runtimeKind: 'local_agent' as const,
          connectionId: 'native-seed',
          modelId: 'native-model',
        })),
        probeConnection: vi.fn(async () => ({
          status: 'ready',
          models: [{ id: 'native-model', name: 'Native' }],
        })),
        cachedCatalogConnection: vi.fn(async () => ({
          status: 'ready',
          models: [{ id: 'native-model', name: 'Native' }],
        })),
        subscribeCatalog: vi.fn(() => () => undefined),
      };
      localStorage.clear();
      const { wrapper } = await mountView({
        [SERVER_STATE_IDENTITY_SCOPE_KEY as symbol]: () => 'seed-owner',
        [AI_LOCAL_AGENT_KEY as symbol]: local,
        [AI_AGENT_REGISTRY_KEY as symbol]: {
          list: vi.fn(async () => ({ instances: [instance], bindings: [] })),
        },
      });
      await flushPromises();
      expect(wrapper.vm.permissionMode).toBe(
        nativePermissionMode === 'auto-approve' ? 'full-access' : 'approval-required',
      );
      fixture.session.chatConversationId.value = 'seed-session';
      await flushPromises();
      wrapper.vm.selectPermission('auto-accept-edits');
      await flushPromises();
      fixture.session.chatConversationId.value = 'another-session';
      await flushPromises();
      expect(wrapper.vm.permissionMode).toBe(
        nativePermissionMode === 'auto-approve' ? 'full-access' : 'approval-required',
      );
      fixture.session.chatConversationId.value = 'seed-session';
      await flushPromises();
      expect(wrapper.vm.permissionMode).toBe('auto-accept-edits');
    },
  );

  it('shows Provider-verified AGY Gemini models in Workspace without starting a second ACP scan', async () => {
    const connection = {
      id: 'native-antigravity',
      driver: 'antigravity' as const,
      name: 'Antigravity (AGY)',
      executablePath: 'agy_acp_server',
      enabled: true,
      revision: 2,
      createdAt: 1,
      updatedAt: 2,
      writeScopes: [],
    };
    const instance = {
      instanceId: 'antigravity',
      driver: 'antigravity' as const,
      name: 'Antigravity (AGY)',
      enabled: true,
      revision: 2,
      createdAt: 1,
      updatedAt: 2,
      legacyConnectionId: connection.id,
    };
    const registry = {
      list: vi.fn(async () => ({ instances: [instance], bindings: [] })),
    };
    const local = {
      listConnections: vi.fn(async () => [connection]),
      getDefaultChoice: vi.fn(async () => ({
        runtimeKind: 'builtin' as const,
      })),
      cachedCatalogConnection: vi.fn(async () => ({
        status: 'ready' as const,
        models: [{ id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' }],
        modelVisibilityContext: 'mvc1:' + 'f'.repeat(64),
      })),
      // This deliberately fails if Workspace opens a second ACP process.
      probeConnection: vi.fn(async () => {
        throw new Error('Unexpected redundant ACP scan');
      }),
      probeDefaultDriver: vi.fn(async () => {
        throw new Error('Unexpected implicit ACP scan');
      }),
      subscribeCatalog: vi.fn(() => () => undefined),
    };
    const { wrapper } = await mountView({
      [AI_AGENT_REGISTRY_KEY as symbol]: registry,
      [AI_LOCAL_AGENT_KEY as symbol]: local,
    });
    await vi.waitFor(() =>
      expect(wrapper.vm.composerModels).toEqual([
        expect.objectContaining({
          agentKey: 'local:native-antigravity',
          agentInstanceId: 'antigravity',
          modelId: 'gemini-3.8-flash',
          modelName: 'Gemini 3.8 Flash',
        }),
      ]),
    );
    expect(local.cachedCatalogConnection).toHaveBeenCalledWith(connection.id);
    expect(local.probeConnection).not.toHaveBeenCalled();
    expect(local.probeDefaultDriver).not.toHaveBeenCalled();

    // User chooses a model displayed in Workspace. Rechecking the native
    // membership must be instant: the host independently validated the
    // identity and revision of this catalog observation.
    fixture.session.chatMessage.value = 'Keep this draft while selecting Gemini';
    await wrapper.vm.selectComposerModel('gemini-3.8-flash', 'local:native-antigravity');
    await flushPromises();
    expect(local.probeConnection).not.toHaveBeenCalled();
    expect(fixture.session.runtimeChoice.value).toEqual({
      runtimeKind: 'local_agent',
      connectionId: connection.id,
      modelId: 'gemini-3.8-flash',
    });
    expect(fixture.session.chatMessage.value).toBe('Keep this draft while selecting Gemini');
    expect(wrapper.vm.canSendMessage).toBe(true);
  });

  it('materializes a default Codex only on explicit selection and maps its real model to a sendable Connection', async () => {
    const implicit = {
      instanceId: 'codex',
      driver: 'codex' as const,
      name: 'Codex',
      accentColor: '#6469da',
      enabled: true,
      revision: 0,
      createdAt: 0,
      updatedAt: 0,
    };
    const connection = {
      id: 'native-codex-uuid',
      driver: 'codex' as const,
      name: 'Codex',
      executablePath: 'codex',
      enabled: true,
      revision: 1,
      createdAt: 10,
      updatedAt: 10,
      writeScopes: [],
    };
    const materialized = {
      ...implicit,
      legacyConnectionId: connection.id,
      revision: 1,
    };
    let saved = false;
    const registry = {
      list: vi.fn(async () => ({
        instances: [saved ? materialized : implicit],
        bindings: [],
      })),
      execute: vi.fn(async () => {
        saved = true;
        return materialized;
      }),
    };
    const local = {
      listConnections: vi.fn(async () => (saved ? [connection] : [])),
      getDefaultChoice: vi.fn(async () => ({
        runtimeKind: 'builtin' as const,
      })),
      cachedCatalogConnection: vi.fn(async () => ({
        status: 'ready',
        models: [{ id: 'real-codex-model', name: 'From Codex model/list' }],
      })),
      subscribeCatalog: vi.fn(() => () => undefined),
    };
    const { wrapper } = await mountView({
      [AI_AGENT_REGISTRY_KEY as symbol]: registry,
      [AI_LOCAL_AGENT_KEY as symbol]: local,
    });
    await flushPromises();
    expect(registry.execute).not.toHaveBeenCalled();
    expect(wrapper.vm.composerAgents).toEqual([
      expect.objectContaining({ id: 'local:codex', configured: false }),
    ]);

    expect(wrapper.vm.composerModels).toEqual([
      expect.objectContaining({
        modelId: 'real-codex-model',
        agentKey: 'local:codex',
      }),
    ]);
    // Discovering the native model must not passively adopt an instance that has
    // no materialized Connection: only an explicit selection may trade builtin
    // for a local_agent route, and only once that route is sendable.
    expect(fixture.session.runtimeChoice.value).toEqual({ runtimeKind: 'builtin' });
    fixture.session.chatMessage.value = 'Preserve the draft';
    registry.execute.mockRejectedValueOnce(new Error('Recoverable materialization failure'));
    await wrapper.vm.selectComposerModel('real-codex-model', 'local:codex');
    expect(fixture.session.runtimeChoice.value).toEqual({
      runtimeKind: 'builtin',
    });
    expect(fixture.session.chatMessage.value).toBe('Preserve the draft');
    expect(await local.listConnections()).toEqual([]);
    local.cachedCatalogConnection.mockRejectedValueOnce(
      new Error('Native discovery failed during selection'),
    );
    await wrapper.vm.selectComposerModel('real-codex-model', 'local:codex');
    expect(fixture.session.runtimeChoice.value).toEqual({
      runtimeKind: 'builtin',
    });
    expect(fixture.session.chatMessage.value).toBe('Preserve the draft');
    expect(await local.listConnections()).toEqual([connection]);
    // Explicit materialization is reusable after a recoverable discovery failure.
    await wrapper.vm.refreshComposerCatalog();
    await wrapper.vm.selectComposerModel('real-codex-model', 'local:' + connection.id);
    await flushPromises();
    expect(registry.execute).toHaveBeenCalledTimes(2);
    expect(registry.execute).toHaveBeenCalledWith({
      action: 'update',
      instanceId: 'codex',
      expectedRevision: 0,
      patch: {},
    });
    expect(fixture.session.runtimeChoice.value).toEqual({
      runtimeKind: 'local_agent',
      connectionId: connection.id,
      modelId: 'real-codex-model',
    });
    expect(fixture.session.chatMessage.value).toBe('Preserve the draft');
    expect(wrapper.vm.composerModels).toEqual([
      expect.objectContaining({
        modelId: 'real-codex-model',
        agentKey: 'local:' + connection.id,
      }),
    ]);
    await wrapper.vm.selectComposerModel('real-codex-model', 'local:' + connection.id);
    expect(fixture.session.runtimeChoice.value).toMatchObject({
      connectionId: connection.id,
      modelId: 'real-codex-model',
    });
    await vi.waitFor(() => expect(wrapper.vm.canSendMessage).toBe(true));
    expect(registry.execute).toHaveBeenCalledTimes(2);
  });

  it('refreshes the persistent BYOA composer after settings invalidation', async () => {
    const revision = ref(0);
    let enabled = false;
    const connection = {
      id: 'native-work',
      driver: 'codex',
      name: 'Work',
      executablePath: 'codex',
      enabled: true,
      revision: 1,
      createdAt: 1,
      updatedAt: 1,
      writeScopes: [],
    };
    const registry = {
      list: vi.fn(async () => ({
        instances: [
          {
            instanceId: 'work',
            driver: 'codex',
            name: 'Work',
            enabled,
            legacyConnectionId: connection.id,
            revision: 1,
            createdAt: 1,
            updatedAt: 1,
          },
        ],
        bindings: [],
      })),
    };
    const local = {
      listConnections: vi.fn(async () => (enabled ? [connection] : [])),
      getDefaultChoice: vi.fn(async () => ({ runtimeKind: 'builtin' })),
      cachedCatalogConnection: vi.fn(async () => ({
        status: 'ready',
        models: [{ id: 'model', name: 'Model' }],
      })),
      subscribeCatalog: vi.fn(() => () => undefined),
    };
    const { wrapper } = await mountView({
      [AI_CONFIGURATION_REVISION_KEY as symbol]: revision,
      [AI_AGENT_REGISTRY_KEY as symbol]: registry,
      [AI_LOCAL_AGENT_KEY as symbol]: local,
    });
    await flushPromises();
    const uid = wrapper.vm.$.uid;
    expect(wrapper.vm.canSendMessage).toBe(false);
    enabled = true;
    revision.value++;
    await flushPromises();
    expect(registry.list.mock.calls.length).toBeGreaterThan(1);
    await wrapper.vm.selectComposerModel('model', 'local:native-work');
    expect(wrapper.vm.canSendMessage).toBe(true);
    expect(wrapper.vm.runtimeChoice).toMatchObject({
      runtimeKind: 'local_agent',
      connectionId: connection.id,
      modelId: 'model',
    });
    expect(wrapper.vm.$.uid).toBe(uid);
    enabled = false;
    revision.value++;
    await flushPromises();
    expect(wrapper.vm.canSendMessage).toBe(false);
  });

  it('guards BYOA connection switches for an existing conversation and while busy', async () => {
    const connections = ['personal', 'work'].map((id) => ({
      id,
      driver: 'codex',
      name: id,
      executablePath: 'codex',
      enabled: true,
      revision: 1,
      createdAt: 1,
      updatedAt: 1,
      writeScopes: [],
    }));
    const registry = {
      list: vi.fn(async () => ({
        instances: connections.map((c) => ({
          instanceId: c.id,
          driver: c.driver,
          name: c.name,
          enabled: true,
          legacyConnectionId: c.id,
          revision: 1,
          createdAt: 1,
          updatedAt: 1,
        })),
        bindings: [],
      })),
    };
    const switched = {
      id: 'same-conversation',
      runtimeKind: 'local_agent',
      connectionId: 'work',
      modelId: 'updated',
      driver: 'codex',
      name: 'Chat',
      updatedAt: 2,
      createdAt: 1,
    };
    const local = {
      switchConversation: vi.fn(async () => switched).mockRejectedValueOnce(new Error('busy')),
      listConnections: vi.fn(async () => connections),
      getDefaultChoice: vi.fn(async () => ({ runtimeKind: 'builtin' })),
      cachedCatalogConnection: vi.fn(async () => ({
        status: 'ready',
        models: [{ id: 'model', name: 'Model' }],
      })),
      subscribeCatalog: vi.fn(() => () => undefined),
    };
    const { wrapper } = await mountView({
      [AI_AGENT_REGISTRY_KEY as symbol]: registry,
      [AI_LOCAL_AGENT_KEY as symbol]: local,
    });
    await flushPromises();
    await wrapper.vm.selectComposerModel('model', 'local:personal');
    fixture.session.chatConversationId.value = 'same-conversation';
    fixture.session.chatMessage.value = 'Keep draft';
    wrapper.vm.permissionMode = 'full-access';
    await wrapper.vm.selectComposerModel('model', 'local:work');
    expect(fixture.session.startNewConversation).not.toHaveBeenCalled();
    expect(fixture.session.chatConversationId.value).toBe('same-conversation');
    expect(fixture.session.chatMessage.value).toBe('Keep draft');
    expect(wrapper.vm.runtimeChoice).toMatchObject({ connectionId: 'personal', modelId: 'model' });
    expect(fixture.session.syncConversationSummary).not.toHaveBeenCalled();
    await wrapper.vm.localAssistant.select({
      runtimeKind: 'local_agent',
      connectionId: 'work',
      modelId: 'updated',
    });
    expect(fixture.listMessages).toHaveBeenCalledWith('same-conversation', 'local_agent');
    expect(local.switchConversation).toHaveBeenCalledTimes(2);
    expect(fixture.session.syncConversationSummary).toHaveBeenCalledWith(switched);
    expect(wrapper.vm.runtimeChoice).toMatchObject({ connectionId: 'work', modelId: 'updated' });
    fixture.session.chatConversationId.value = null;
    await wrapper.vm.selectComposerModel('model', 'local:work');
    expect(wrapper.vm.runtimeChoice).toMatchObject({ connectionId: 'work', modelId: 'model' });
    expect(wrapper.vm.permissionMode).toBe('approval-required');
    fixture.session.chatLoading.value = true;
    await wrapper.vm.selectComposerModel('model', 'local:personal');
    expect(wrapper.vm.runtimeChoice).toMatchObject({ connectionId: 'work' });
    fixture.session.chatLoading.value = false;
  });

  it('keeps the conversation and composer draft when changing the same Agent model', async () => {
    const { wrapper } = await mountView();
    fixture.session.runtimeChoice.value = {
      runtimeKind: 'local_agent',
      connectionId: 'agent-one',
      modelId: 'old',
    };
    fixture.session.chatConversationId.value = 'native-conversation';
    fixture.session.chatMessage.value = 'Keep my draft';
    await wrapper.vm.localAssistant.select({
      runtimeKind: 'local_agent',
      connectionId: 'agent-one',
      modelId: 'new',
    });
    expect(fixture.session.startNewConversation).not.toHaveBeenCalled();
    expect(fixture.session.chatConversationId.value).toBe('native-conversation');
    expect(fixture.session.chatMessage.value).toBe('Keep my draft');
    expect(fixture.session.runtimeChoice.value.modelId).toBe('new');
    await wrapper.vm.localAssistant.select({
      runtimeKind: 'local_agent',
      connectionId: 'agent-two',
      modelId: 'new',
    });
    expect(fixture.session.startNewConversation).not.toHaveBeenCalled();
    expect(fixture.session.runtimeChoice.value).toMatchObject({
      connectionId: 'agent-one',
      modelId: 'new',
    });
  });

  it.each(['goal.create', 'task.create', 'knowledge.capture'] as const)(
    'restores %s history without opening its native business review',
    async (kind) => {
      localStorage.setItem(
        'ai:conversation-workflow-map:v3',
        JSON.stringify({
          'history-conversation': { activeRunId: 'history-run' },
        }),
      );
      fixture.getRun.mockResolvedValue({
        runId: 'history-run',
        conversationId: 'history-conversation',
        kind,
        status: 'suspended',
        createdAt: 1,
        updatedAt: 2,
      });
      const { wrapper, router, shell } = await mountView();
      const before = JSON.stringify(shell.$state);
      await wrapper.vm.selectConversation({
        id: 'history-conversation',
        name: 'History',
      });
      await flushPromises();
      expect(fixture.getRun).toHaveBeenCalledWith({ runId: 'history-run' });
      const workflow =
        kind === 'goal.create'
          ? fixture.goal
          : kind === 'task.create'
            ? fixture.task
            : fixture.knowledge;
      if (kind === 'knowledge.capture') {
        // Direct writes have no native review surface to keep closed.
        expect(workflow.projectRun).toHaveBeenCalledWith(
          expect.objectContaining({ kind, runId: 'history-run' }),
        );
      } else {
        expect(workflow.projectRun).toHaveBeenCalledWith(
          expect.objectContaining({ kind, runId: 'history-run' }),
          false,
        );
      }
      expect(fixture.session.chatConversationId.value).toBe('history-conversation');
      expect(fixture.openGoal).not.toHaveBeenCalled();
      expect(fixture.openTask).not.toHaveBeenCalled();
      expect(fixture.openKnowledge).not.toHaveBeenCalled();
      expect(router.currentRoute.value.fullPath).toBe('/goals/current-goal');
      expect(JSON.stringify(shell.$state)).toBe(before);
      wrapper.unmount();
    },
  );

  it.each(
    (['select', 'new'] as const).flatMap((action) =>
      (['chat', 'knowledge-qa'] as const).map((mode) => ({ action, mode })),
    ),
  )(
    'allows $mode conversation $action beside an unsaved business form',
    async ({ action, mode }) => {
      const { wrapper, shell } = await mountView();
      await wrapper.vm.startNewConversation(mode);
      fixture.session.startNewConversation.mockClear();
      shell.setSurfaceStatus('dirty');
      const before = JSON.stringify(shell.$state);
      const originalConfirm = window.confirm;
      const confirm = vi.fn(() => false);
      window.confirm = confirm;
      if (action === 'select') await wrapper.vm.selectConversation({ id: 'chat-b', name: 'B' });
      else await wrapper.vm.startNewConversation();
      expect(confirm).not.toHaveBeenCalled();
      expect(fixture.confirm).not.toHaveBeenCalled();
      if (action === 'select') expect(fixture.session.chatConversationId.value).toBe('chat-b');
      else expect(fixture.session.startNewConversation).toHaveBeenCalled();
      expect(JSON.stringify(shell.$state)).toBe(before);
      window.confirm = originalConfirm;
      wrapper.unmount();
    },
  );

  it('retains the existing native Workflow review leave protection', async () => {
    localStorage.setItem(
      'ai:conversation-workflow-map:v3',
      JSON.stringify({ 'review-conversation': { activeRunId: 'review-run' } }),
    );
    fixture.getRun.mockResolvedValue({
      runId: 'review-run',
      conversationId: 'review-conversation',
      kind: 'goal.create',
      status: 'suspended',
      createdAt: 1,
      updatedAt: 2,
    });
    const { wrapper, shell } = await mountView();
    await wrapper.vm.selectConversation({
      id: 'review-conversation',
      name: 'Review',
    });
    shell.setSurfaceStatus('dirty');
    const confirm = vi.fn(() => false);
    window.confirm = confirm;
    fixture.confirm.mockResolvedValue(false);
    await wrapper.vm.selectConversation({ id: 'chat-b', name: 'B' });
    expect(fixture.session.chatConversationId.value).toBe('review-conversation');
    expect(fixture.confirm).toHaveBeenCalledOnce();
    expect(confirm).not.toHaveBeenCalled();
    await wrapper.vm.startNewConversation();
    expect(fixture.session.startNewConversation).not.toHaveBeenCalled();
    expect(shell.surfaceStatus).toBe('dirty');
    wrapper.unmount();
  });

  it('keeps automatic navigation for a Goal completed during live execution', async () => {
    localStorage.setItem(
      'ai:conversation-workflow-map:v3',
      JSON.stringify({ 'live-conversation': { activeRunId: 'live-run' } }),
    );
    fixture.getRun.mockResolvedValue({
      runId: 'live-run',
      conversationId: 'live-conversation',
      kind: 'goal.create',
      status: 'running',
      createdAt: 1,
      updatedAt: 2,
    });
    const { wrapper, router } = await mountView();
    await wrapper.vm.selectConversation({
      id: 'live-conversation',
      name: 'Live',
    });
    await flushPromises();
    await fixture.goal.projectRun({
      runId: 'live-run',
      conversationId: 'live-conversation',
      kind: 'goal.create',
      status: 'completed',
      result: {
        workflowRunId: 'live-run',
        revision: 1,
        status: 'success',
        referenceMap: { goal: 'new-goal' },
        relationIds: {},
        failures: [],
        retryable: false,
      },
      createdAt: 1,
      updatedAt: 3,
    });
    await flushPromises();
    expect(router.currentRoute.value.fullPath).toBe('/goals/new-goal');
    wrapper.unmount();
  });

  it('does not deep-link to a completed Goal restored from another conversation', async () => {
    localStorage.setItem(
      'ai:conversation-workflow-map:v3',
      JSON.stringify({
        'history-conversation': { activeRunId: 'history-run' },
      }),
    );
    fixture.getRun.mockResolvedValue({
      runId: 'history-run',
      conversationId: 'history-conversation',
      kind: 'goal.create',
      status: 'completed',
      result: {
        workflowRunId: 'history-run',
        revision: 1,
        status: 'success',
        referenceMap: { goal: 'historical-goal' },
        relationIds: {},
        failures: [],
        retryable: false,
      },
      createdAt: 1,
      updatedAt: 2,
    });
    const { wrapper, router, shell } = await mountView();
    const before = JSON.stringify(shell.$state);
    await wrapper.vm.selectConversation({
      id: 'history-conversation',
      name: 'History',
    });
    await flushPromises();
    expect(router.currentRoute.value.fullPath).toBe('/goals/current-goal');
    expect(JSON.stringify(shell.$state)).toBe(before);
    wrapper.unmount();
  });
});

/** Real renderer clients/DTOs + Registry/SQLite/Runtime/Driver. Only Electron IPC
 * delivery and the external Codex process are fixtures; no native executable or
 * private Home is used. The unrelated business workflow projections above stay stubbed.
 */
async function nativeFlow() {
  const directory = await mkdtemp(join(tmpdir(), 'memoflow-native-flow-'));
  vi.stubEnv('CODEX_HOME', directory);
  const rawFlow = createNativeAgentFlowFixture(directory);
  const ipc = rawFlow.ipc as unknown as Parameters<typeof createLocalAgentIpcClient>[0];
  const flow = {
    ...rawFlow,
    local: createLocalAgentIpcClient(ipc),
    registryClient: createAgentRegistryIpcClient(ipc),
    assistant: createAssistantRuntimeIpcClient(ipc),
  };
  fixture.goal.goalWorkflowRun.value = null;
  fixture.task.taskWorkflowRun.value = null;
  fixture.knowledge.knowledgeCaptureRun.value = null;
  fixture.realSession = true;
  fixture.service = {
    listConversations: vi.fn(async () => ok({ data: [], total: 0, page: 1, pageSize: 24 })),
    createConversation: vi.fn(() => {
      throw new Error('Native chat must not use builtin creation');
    }),
    updateConversation: vi.fn(async () => ok(null)),
  } as unknown as import('./types').AIChatService;
  return {
    ...flow,
    provide: {
      [AI_AGENT_REGISTRY_KEY as symbol]: flow.registryClient,
      [AI_LOCAL_AGENT_KEY as symbol]: flow.local,
      [AI_ASSISTANT_RUNTIME_KEY as symbol]: flow.assistant,
      [AI_RUNTIME_USAGE_KEY as symbol]: { get: vi.fn() },
      [AI_WORKFLOW_RUNTIME_KEY as symbol]: {
        get: vi.fn(),
        streamWorkspaceEvents: vi.fn(async () => {}),
      },
      [ASSISTANT_SURFACE_KEY as symbol]: 'desktop',
      [SERVER_STATE_IDENTITY_SCOPE_KEY as symbol]: flow.identity,
    },
    async close() {
      await flow.close();
      vi.unstubAllEnvs();
      fixture.realSession = false;
      await rm(directory, { recursive: true, force: true });
    },
  };
}

// A full app-vue run on a shared 4-core host starves these polls well past the 1s default.
const waitFor = <T>(callback: () => T | Promise<T>) =>
  vi.waitFor(callback, { timeout: 10_000, interval: 100 });

it('refreshes the picker after adding a disabled provider without switching or sending the open chat', async () => {
  const { installSettingUiHost } = await import('@ai-ui-test-host/di/setting-ui-host');
  installSettingUiHost();
  const flow = await nativeFlow();
  const revision = ref(0);
  let wrapper: Awaited<ReturnType<typeof mountView>>['wrapper'] | undefined;
  try {
    await flow.store.initializeNewProfile('profile-a');
    const source = (await flow.store.listConnections('profile-a')).find(
      (item) => item.driver === 'codex',
    )!;
    await flow.local.probeConnection(source.id);
    const chat = await flow.local.createConversation({
      name: 'Open chat',
      connectionId: source.id,
      modelId: 'fixture-model',
    });
    fixture.invalidateConfiguration.mockImplementationOnce(() => {
      revision.value++;
    });
    ({ wrapper } = await mountView(
      {
        ...flow.provide,
        [AI_CONFIGURATION_REVISION_KEY as symbol]: revision,
      },
      { providerDialog: true },
    ));
    await waitFor(() => expect(wrapper!.vm.existingProviderSlugs).toContain('codex'));
    await wrapper.vm.selectConversation(chat);
    const previousChoice = { ...wrapper.vm.runtimeChoice };
    expect(previousChoice).toMatchObject({ connectionId: source.id });
    wrapper.vm.chatMessage = 'Keep the draft while adding a provider';
    const controls = wrapper.getComponent({ name: 'AIComposerControls' });
    expect(controls.props('canAddProvider')).toBe(true);
    controls.vm.$emit('addProvider');
    await nextTick();
    await vi.dynamicImportSettled();
    const dialog = wrapper.getComponent({ name: 'AddProviderInstanceDialog' });
    expect(dialog.props('existingSlugs')).toContain('codex');
    await flow.registryClient.execute({
      action: 'create',
      instance: {
        instanceId: 'extra-codex',
        driver: 'codex',
        name: 'Extra',
        accentColor: '#6469da',
        enabled: false,
        nativeConfig: {
          executablePath: process.execPath,
          writeScopes: [],
        },
      },
    });
    fixture.invalidateConfiguration();
    await waitFor(() => expect(wrapper!.vm.existingProviderSlugs).toContain('extra-codex'));
    expect(revision.value).toBe(1);
    dialog.vm.$emit('close');
    await nextTick();
    expect(wrapper.findComponent({ name: 'AddProviderInstanceDialog' }).exists()).toBe(false);
    expect(wrapper.vm.runtimeChoice).toEqual(previousChoice);
    expect(wrapper.vm.chatConversationId).toBe(chat.id);
    expect(wrapper.vm.chatMessage).toBe('Keep the draft while adding a provider');
    expect(flow.requests.some(([method]) => method === 'turn/start')).toBe(false);
  } finally {
    wrapper?.unmount();
    await flow.close();
  }
}, 30000);

it('projects the active handoff from native summaries and revokes only its displayed grant', async () => {
  localStorage.clear();
  const flow = await nativeFlow();
  let wrapper: Awaited<ReturnType<typeof mountView>>['wrapper'] | undefined;
  try {
    const create = (name: string) =>
      flow.store.createConnection('profile-a', {
        driver: 'codex',
        name,
        executablePath: process.execPath,
        homePath: process.env.CODEX_HOME,
        enabled: true,
        writeScopes: [],
      });
    const source = await create('Personal');
    const target = await create('Work');
    const modelId = 'fixture-model';
    const chat = await flow.local.createConversation({
      name: 'Handoff',
      connectionId: source.id,
      modelId,
    });
    await flow.store.saveMessage(
      'profile-a',
      {
        id: 'reviewed',
        conversationId: chat.id,
        role: 'user',
        content: 'Only this',
        attachments: [],
        createdAt: 1,
      },
      true,
    );
    const revoke = vi.spyOn(flow.local, 'revokeHandoff');
    const selection = [{ id: 'reviewed', role: 'user' as const, content: 'Only this' }];
    const expected = {
      owner: 'profile-a',
      conversationId: chat.id,
      source: { id: source.id, modelId, revision: source.revision, createdAt: source.createdAt },
      target: { id: target.id, modelId, revision: target.revision, createdAt: target.createdAt },
    };
    // Exercise both client serialization and authenticated host validation.
    await expect(
      flow.local.switchConversation(chat.id, target.id, modelId, selection, {
        ...expected,
        owner: 'profile-b',
      }),
    ).rejects.toThrow();
    const switched = await flow.local.switchConversation(
      chat.id,
      target.id,
      modelId,
      selection,
      expected,
    );
    expect(switched.pendingHandoff?.sourceBinding).toEqual(expected.source);
    ({ wrapper } = await mountView(flow.provide, {
      composerOnly: false,
      hideConversationSidebar: true,
    }));
    await flushPromises();
    await wrapper.vm.selectConversation(switched);
    await wrapper.vm.loadConversationList();
    await flushPromises();
    const receipt = () => wrapper!.get('[data-testid="handoff-receipt"]').text();
    expect(receipt()).toContain('1 selected.');
    expect(receipt()).not.toContain('not included');
    const grant = (await flow.local.listConversations())[0]!.handoffReceipt!;
    wrapper.getComponent('[data-testid="revoke-handoff"]').vm.$emit('click');
    await waitFor(() => expect(receipt()).toContain('revoked'));
    expect(revoke).toHaveBeenCalledWith(chat.id, grant.grantId);
    expect(wrapper.find('[data-testid="revoke-handoff"]').exists()).toBe(false);
    await flow.local.switchConversation(chat.id, source.id, modelId, selection);
    await flow.assistant.streamMessage(
      {
        type: 'message',
        conversationId: chat.id,
        runtimeKind: 'local_agent',
        surface: 'desktop',
        content: 'Next',
        modelId,
      },
      {},
    );
    await wrapper.vm.loadConversationList();
    await waitFor(() => expect(receipt()).toContain('1 in request'));
    expect(receipt()).toContain('delivery not confirmed');
    expect(wrapper.find('[data-testid="revoke-handoff"]').exists()).toBe(false);
    expect(flow.requests.filter(([method]) => method === 'turn/start')).toHaveLength(1);
  } finally {
    wrapper?.unmount();
    await flow.close();
  }
}, 30000);
it('sends the exact configured Codex slug through registry, probe, cached picker and turn/start', async () => {
  localStorage.clear();
  const flow = await nativeFlow();
  let wrapper: Awaited<ReturnType<typeof mountView>>['wrapper'] | undefined;
  try {
    await flow.store.initializeNewProfile('profile-a');
    const instance = (await flow.registry.list('profile-a')).instances.find(
      (entry) => entry.instanceId === 'codex',
    )!;
    const id = instance.legacyConnectionId!;
    const customModels = [
      { slug: 'team/exact-v1', name: 'Team model' },
      { slug: 'fixture-model', name: 'Renamed' },
    ];
    await flow.registryClient.execute({
      action: 'update',
      instanceId: 'codex',
      expectedRevision: instance.revision,
      patch: { nativeConfig: { customModels } },
    });
    expect((await flow.store.getConnection('profile-a', id)).customModels).toEqual(customModels);
    const expected = {
      status: 'ready',
      models: [
        { id: 'fixture-model', name: 'Renamed' },
        { id: 'team/exact-v1', name: 'Team model', isCustom: true },
      ],
    };
    expect(await flow.local.probeConnection(id)).toMatchObject(expected);
    expect(await flow.local.cachedCatalogConnection(id)).toMatchObject(expected);
    ({ wrapper } = await mountView(flow.provide));
    await waitFor(() =>
      expect(
        wrapper!.vm.composerModels.some((m: { modelId: string }) => m.modelId === 'team/exact-v1'),
      ).toBe(true),
    );
    await wrapper.vm.selectComposerModel('team/exact-v1', 'local:' + id);
    await flushPromises();
    const composer = wrapper.findComponent({ name: 'AIFooterComposer' });
    expect(composer.props('canSend')).toBe(true);
    composer.vm.$emit('update:modelValue', 'Hello');
    composer.vm.$emit('send');
    await waitFor(() => expect(wrapper!.vm.chatTimeline.at(-1)?.status).toBe('success'));
    expect(flow.requests.filter(([method]) => method === 'turn/start')).toEqual([
      ['turn/start', expect.objectContaining({ model: 'team/exact-v1' })],
    ]);
    const saved = (await flow.registry.list('profile-a')).instances.find(
      (entry) => entry.instanceId === 'codex',
    )!;
    expect(saved.nativeConfig?.customModels).toEqual(customModels);
    await flow.registryClient.execute({
      action: 'update',
      instanceId: 'codex',
      expectedRevision: saved.revision,
      patch: { nativeConfig: { customModels: [] } },
    });
    expect(await flow.local.probeConnection(id)).toMatchObject({
      status: 'ready',
      models: [{ id: 'fixture-model', name: 'Fixture model' }],
    });
  } finally {
    wrapper?.unmount();
    await flow.close();
  }
}, 30000);

it.each(['first-run preset', 'saved instance'])(
  'integrates Registry → Probe → Select → Connection → Compose → Send for %s with Profile and quota isolation',
  async (kind) => {
    localStorage.clear();
    const flow = await nativeFlow();
    let wrapper: Awaited<ReturnType<typeof mountView>>['wrapper'] | undefined;
    try {
      await flow.store.initializeNewProfile('profile-a');
      const before = await flow.store.listConnections('profile-a');
      const codex = before.find((item) => item.driver === 'codex')!;
      const probe = await flow.local.probeConnection(codex.id);
      expect(probe).toMatchObject({
        status: 'ready',
        models: [{ id: 'fixture-model' }],
      });
      expect(
        (await flow.registry.list('profile-a')).instances.find((i) => i.instanceId === 'codex')
          ?.enabled,
      ).toBe(true);
      expect(await flow.store.listConnections('profile-a')).toEqual(before);
      expect(flow.requests.some(([method]) => method === 'turn/start')).toBe(false);

      if (kind === 'saved instance') {
        await flow.local.setDefaultChoice({
          runtimeKind: 'local_agent',
          connectionId: codex.id,
          modelId: 'fixture-model',
        });
      }
      const configured = await flow.store.listConnections('profile-a');
      ({ wrapper } = await mountView(flow.provide));
      await flushPromises();
      if (kind === 'saved instance') {
        await waitFor(() => expect(wrapper!.vm.canSendMessage).toBe(true));
        expect(wrapper.vm.runtimeChoice).toMatchObject({
          connectionId: codex.id,
          modelId: 'fixture-model',
        });
      }
      expect(await flow.store.listConnections('profile-a')).toEqual(configured);
      const instance = (await flow.registry.list('profile-a')).instances.find(
        (i) => i.instanceId === 'codex',
      )!;
      await waitFor(() =>
        expect(
          wrapper!.vm.composerModels.filter(
            (model: { agentInstanceId?: string }) => model.agentInstanceId === 'codex',
          ),
        ).toHaveLength(1),
      );
      expect(flow.requests.filter(([method]) => method === 'turn/start')).toHaveLength(0);
      await wrapper.vm.selectComposerModel(
        'fixture-model',
        `local:${instance.legacyConnectionId ?? 'codex'}`,
      );
      const connection = await flow.store.getConnection('profile-a', codex.id);
      expect(await flow.store.listConnections('profile-a')).toHaveLength(2);
      expect(connection.instanceSlug).toBe('codex');
      // Explicit verification is the only path that writes a ready snapshot;
      // composition itself never probes.
      await flow.local.probeConnection(connection.id);
      await wrapper.vm.selectComposerModel('fixture-model', `local:${connection.id}`);
      await flushPromises();
      expect(wrapper.vm.runtimeChoice).toEqual({
        runtimeKind: 'local_agent',
        connectionId: connection.id,
        modelId: 'fixture-model',
      });
      const composer = wrapper.findComponent({ name: 'AIFooterComposer' });
      expect(composer.props('canSend')).toBe(true);
      expect(flow.requests.filter(([method]) => method === 'turn/start')).toHaveLength(0);
      composer.vm.$emit('update:modelValue', 'Hello from profile A');
      composer.vm.$emit('send');
      await waitFor(() => expect(wrapper!.vm.chatTimeline.at(-1)?.status).toBe('success'));
      await waitFor(() => expect(wrapper!.vm.chatLoading).toBe(false));
      await flushPromises();
      expect(wrapper.vm.chatTimeline.at(-1)?.content).toBe('Fixture answer');
      expect(wrapper.vm.chatTimeline.at(-1)?.status).toBe('success');
      const conversationId = wrapper.vm.chatConversationId;
      expect(await flow.store.getConversation('profile-a', conversationId)).toMatchObject({
        connectionId: connection.id,
        modelId: 'fixture-model',
      });
      const turns = flow.requests.filter(([method]) => method === 'turn/start');
      expect(turns).toHaveLength(1);
      expect(turns[0][1]).toMatchObject({
        model: 'fixture-model',
        input: [
          {
            type: 'text',
            text: expect.stringContaining('Hello from profile A'),
          },
        ],
      });
      expect(fixture.service.createConversation).not.toHaveBeenCalled();

      await waitFor(() => expect(wrapper!.vm.canSendMessage).toBe(true));
      flow.setFailure();
      wrapper
        .findComponent({ name: 'AIFooterComposer' })
        .vm.$emit('update:modelValue', 'Preserve this limited request');
      expect(wrapper.vm.chatMessage).toBe('Preserve this limited request');
      wrapper.findComponent({ name: 'AIFooterComposer' }).vm.$emit('send');
      await waitFor(() =>
        expect(wrapper!.vm.chatTimeline.at(-1)?.errorMessage).toBe(
          enErrors.LOCAL_AGENT_QUOTA_EXHAUSTED,
        ),
      );
      await waitFor(() => expect(wrapper!.vm.chatLoading).toBe(false));
      await flushPromises();
      expect(flow.requests.filter(([method]) => method === 'turn/start')).toHaveLength(2);
      expect(wrapper.vm.chatTimeline.at(-1)?.errorMessage).toBe(
        enErrors.LOCAL_AGENT_QUOTA_EXHAUSTED,
      );
      expect(wrapper.vm.chatMessage).toBe('Preserve this limited request');
      await waitFor(() =>
        expect(wrapper!.find('[data-testid="ai-native-execution-status"]').exists()).toBe(true),
      );
      expect(wrapper.get('[data-testid="ai-native-execution-status"]').text()).toContain(
        'insufficient quota',
      );
      expect(wrapper.vm.runtimeChoice).toMatchObject({
        connectionId: connection.id,
        modelId: 'fixture-model',
      });
      expect(flow.requests.filter(([method]) => method === 'turn/start')).toHaveLength(2);

      wrapper.unmount();
      await flow.switchProfile();
      await flow.store.initializeNewProfile('profile-b');
      ({ wrapper } = await mountView(flow.provide));
      await flushPromises();
      expect(wrapper.vm.runtimeChoice).toEqual({ runtimeKind: 'builtin' });
      expect(wrapper.find('[data-testid="ai-native-execution-status"]').exists()).toBe(false);
      const otherConnection = (await flow.store.listConnections('profile-b')).find(
        (item) => item.driver === 'codex',
      )!;
      expect(await flow.local.listConversations()).toEqual([]);
      await expect(flow.store.getConversation('profile-b', conversationId)).rejects.toThrow();
      // A new Profile has no snapshot yet. An explicit check seeds one; the
      // catalog then converges through the snapshot event, not a composer probe.
      await flow.local.probeConnection(otherConnection.id);
      await waitFor(() =>
        expect(
          wrapper!.vm.composerModels.filter(
            (model: { agentInstanceId?: string }) => model.agentInstanceId === 'codex',
          ),
        ).toHaveLength(1),
      );
      await wrapper.vm.selectComposerModel('fixture-model', `local:${otherConnection.id}`);
      expect(otherConnection.id).not.toBe(connection.id);
      await expect(flow.store.getConnection('profile-b', connection.id)).rejects.toThrow();
      const otherProbe = await flow.local.probeConnection(otherConnection.id);
      expect(otherProbe).toMatchObject({
        status: 'ready',
        account: { email: 'profile-b@example.test' },
      });
      expect(otherProbe).not.toHaveProperty('lastExecutionFailure');
      await wrapper.vm.selectComposerModel('fixture-model', `local:${otherConnection.id}`);
      await flushPromises();
      const otherComposer = wrapper.findComponent({ name: 'AIFooterComposer' });
      expect(otherComposer.props('canSend')).toBe(true);
      otherComposer.vm.$emit('update:modelValue', 'Hello from profile B');
      otherComposer.vm.$emit('send');
      await waitFor(() => expect(wrapper!.vm.chatTimeline.at(-1)?.status).toBe('success'));
      await waitFor(() => expect(wrapper!.vm.chatLoading).toBe(false));
      await flushPromises();
      expect(wrapper.vm.chatTimeline.at(-1)?.content).toBe('Fixture answer');
      expect(wrapper.vm.runtimeChoice).toMatchObject({
        connectionId: otherConnection.id,
        modelId: 'fixture-model',
      });
      expect(wrapper.vm.chatConversationId).not.toBe(conversationId);
      expect(wrapper.find('[data-testid="ai-native-execution-status"]').exists()).toBe(false);
      expect((await flow.local.listConversations()).map((item) => item.id)).toEqual([
        wrapper.vm.chatConversationId,
      ]);
      expect(flow.requests.filter(([method]) => method === 'turn/start')).toHaveLength(3);

      expect(
        (await flow.store.listMessages('profile-a', conversationId)).messages
          .filter((m) => m.role === 'user')
          .map((m) => m.content),
      ).toEqual(['Hello from profile A', 'Preserve this limited request']);
      expect(fixture.service.createConversation).not.toHaveBeenCalled();
    } finally {
      wrapper?.unmount();
      await flow.close();
    }
  },
  // The full Registry → Probe → Select → Connection → Compose → Send flow runs two profiles
  // with real storage and many vi.waitFor polls; on a loaded host it exceeds the 5s default.
  30_000,
);

describe('conversation deletion confirmation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fixture.realSession = false;
    fixture.confirm.mockReset();
    fixture.session.deleteConversation.mockReset();
    fixture.session.deleteConversation.mockResolvedValue(true);
  });

  it('confirms a single deletion through the shared destructive dialog, not the native one', async () => {
    const { wrapper } = await mountView();
    const nativeConfirm = vi.fn(() => true);
    window.confirm = nativeConfirm;

    fixture.confirm.mockResolvedValue(false);
    await wrapper.vm.deleteConversation('conversation-a');
    expect(fixture.confirm).toHaveBeenCalledWith(
      expect.objectContaining({ variant: 'destructive' }),
    );
    expect(fixture.session.deleteConversation).not.toHaveBeenCalled();

    fixture.confirm.mockResolvedValue(true);
    await wrapper.vm.deleteConversation('conversation-a');
    expect(fixture.session.deleteConversation).toHaveBeenCalledWith(
      'conversation-a',
      expect.anything(),
      expect.any(Function),
      expect.any(Function),
      false,
    );
    expect(nativeConfirm).not.toHaveBeenCalled();
  });

  it('keeps bulk cancellation and per-item results behind the shared dialog', async () => {
    const { wrapper } = await mountView();
    const nativeConfirm = vi.fn(() => true);
    window.confirm = nativeConfirm;

    fixture.confirm.mockResolvedValue(false);
    await expect(wrapper.vm.deleteConversations(['a', 'b'])).resolves.toEqual([]);
    expect(fixture.session.deleteConversation).not.toHaveBeenCalled();

    fixture.confirm.mockResolvedValue(true);
    fixture.session.deleteConversation.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await expect(wrapper.vm.deleteConversations(['a', 'a', 'b'])).resolves.toEqual([
      { id: 'a', success: true },
      { id: 'b', success: false },
    ]);
    expect(fixture.session.deleteConversation).toHaveBeenCalledTimes(2);
    // 批量删除静默逐条提示，结果由侧栏汇总（#831）。
    expect(fixture.session.deleteConversation).toHaveBeenCalledWith(
      'b',
      expect.anything(),
      expect.any(Function),
      expect.any(Function),
      true,
    );
    expect(nativeConfirm).not.toHaveBeenCalled();
  });
});

/**
 * Issue #951: focus layout only owns the business panel. The chat page owns its
 * composer now, but the shell hides the whole chat column in focus, so the input
 * unmounts with it — it would have nowhere to land turns — and leaving focus
 * remounts it with focus handed back.
 */
describe('chat composer across layouts', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fixture.confirm.mockReset();
    fixture.realSession = false;
    fixture.goal.goalWorkflowRun.value = null;
    fixture.task.taskWorkflowRun.value = null;
    fixture.knowledge.knowledgeCaptureRun.value = null;
    fixture.session.chatConversationId.value = null;
    fixture.session.chatMessage.value = '';
    fixture.session.chatLoading.value = false;
    fixture.session.runtimeChoice.value = { runtimeKind: 'builtin' };
  });

  async function mountHostedView(composerVisible: boolean) {
    const host = document.createElement('div');
    document.body.appendChild(host);
    onTestFinished(() => host.remove());
    const view = await mountView(
      {},
      {
        composerOnly: false,
        hideConversationSidebar: true,
        composerVisible,
        composerProbe: true,
        attachTo: host,
      },
    );
    await flushPromises();
    return view;
  }

  it('renders no composer while the chat column is hidden (focus)', async () => {
    const { wrapper } = await mountHostedView(false);

    expect(wrapper.findComponent({ name: 'AIFooterComposer' }).exists()).toBe(false);
    // The conversation itself keeps living: only the orphaned input is gone.
    expect(wrapper.find('[data-testid="ai-chat-view"]').exists()).toBe(true);
  });

  it('keeps an unsent draft across the layout switch', async () => {
    const { wrapper } = await mountHostedView(false);
    fixture.session.chatMessage.value = 'draft across layouts';
    await nextTick();
    expect(wrapper.findComponent({ name: 'AIFooterComposer' }).exists()).toBe(false);

    await wrapper.setProps({ composerVisible: true });
    await flushPromises();

    const composer = wrapper.findComponent({ name: 'AIFooterComposer' });
    expect(composer.exists()).toBe(true);
    expect(composer.props('modelValue')).toBe('draft across layouts');
    expect(fixture.session.chatMessage.value).toBe('draft across layouts');
  });

  it('re-renders the composer and focuses it when the chat column returns', async () => {
    const { wrapper } = await mountHostedView(false);
    expect(wrapper.findComponent({ name: 'AIFooterComposer' }).exists()).toBe(false);

    // The shell shows the column and asks for focus in the same exit-focus step.
    await wrapper.setProps({ composerVisible: true });
    wrapper.vm.requestComposerFocus();
    await flushPromises();

    const textarea = wrapper.get('[data-testid="composer-probe-textarea"]')
      .element as HTMLTextAreaElement;
    expect(document.activeElement).toBe(textarea);
  });
});

it('queues only after clicking during a live native turn and sends the edited text once', async () => {
  localStorage.clear();
  const flow = await nativeFlow();
  let wrapper: Awaited<ReturnType<typeof mountView>>['wrapper'] | undefined;
  try {
    await flow.store.initializeNewProfile('profile-a');
    const connection = (await flow.store.listConnections('profile-a')).find(
      (item) => item.driver === 'codex',
    )!;
    await flow.local.probeConnection(connection.id);
    await flow.local.setDefaultChoice({
      runtimeKind: 'local_agent',
      connectionId: connection.id,
      modelId: 'fixture-model',
    });
    ({ wrapper } = await mountView(flow.provide));
    await waitFor(() => expect(wrapper!.vm.canSendMessage).toBe(true));
    for (const entity of wrapper.vm.composerContextEntities)
      wrapper.vm.removeContextEntity(entity.entityType, entity.id);
    const composer = wrapper.findComponent({ name: 'AIFooterComposer' });
    const dispatch = flow.assistant.streamMessage.bind(flow.assistant);
    const gate = Promise.withResolvers<void>();
    const ready = Promise.withResolvers<void>();
    const spy = vi
      .spyOn(flow.assistant, 'streamMessage')
      .mockImplementationOnce(async (command, handlers, signal) => {
        const delayed: AssistantRuntimeEvent[] = [];
        await dispatch(
          command,
          {
            onEvent: (event) => {
              if (event.type === 'assistant.run.started') handlers.onEvent?.(event);
              else delayed.push(event);
            },
          },
          signal,
        );
        ready.resolve();
        await gate.promise;
        delayed.forEach((event) => handlers.onEvent?.(event));
      });
    composer.vm.$emit('update:modelValue', 'First');
    composer.vm.$emit('send');
    await ready.promise;
    try {
      composer.vm.$emit('update:modelValue', 'queued');
      await nextTick();
      const bar = () => wrapper!.get('[data-testid="queued-turn"]');
      wrapper!.getComponent('[data-testid="queued-turn"] button-stub').vm.$emit('click');
      await nextTick();
      expect(bar().text()).toContain('queued');
      wrapper!.getComponent('[data-testid="queued-turn"] button-stub').vm.$emit('click');
      await nextTick();
      expect(wrapper!.vm.chatMessage).toBe('queued');
      composer.vm.$emit('update:modelValue', 'edited next');
      await nextTick();
      wrapper!.getComponent('[data-testid="queued-turn"] button-stub').vm.$emit('click');
      await nextTick();
      expect(bar().text()).toContain('edited next');
      composer.vm.$emit('update:modelValue', 'another');
      await nextTick();
      wrapper!.getComponent('[data-testid="queue-add"]').vm.$emit('click');
      await nextTick();
      const rows = () => bar().findAll('li');
      expect(rows().map((row) => row.get('span').text())).toEqual(['edited next', 'another']);
      rows()[1]!.findAllComponents({ name: 'Button' })[0]!.vm.$emit('click');
      await nextTick();
      expect(rows().map((row) => row.get('span').text())).toEqual(['another', 'edited next']);
      rows()[0]!.findAllComponents({ name: 'Button' }).at(-1)!.vm.$emit('click');
      await nextTick();
      expect(rows().map((row) => row.get('span').text())).toEqual(['edited next']);
      for (const text of ['two', 'three', 'four']) {
        composer.vm.$emit('update:modelValue', text);
        await nextTick();
        wrapper!.getComponent('[data-testid="queue-add"]').vm.$emit('click');
        await nextTick();
      }
      expect(rows()).toHaveLength(2);
      expect(rows()[1]!.attributes('aria-setsize')).toBe('4');
      const expand = () => bar().get('[data-testid="queue-toggle"]');
      expect(expand().attributes('aria-expanded')).toBe('false');
      rows()[1]!.findAllComponents({ name: 'Button' })[1]!.vm.$emit('click');
      await nextTick();
      expect(rows().map((row) => row.get('span').text())).toEqual([
        'edited next',
        'three',
        'two',
        'four',
      ]);
      await expand().trigger('click');
      expect(rows()).toHaveLength(2);
      composer.vm.$emit('edit-latest-queued');
      await flushPromises();
      expect(wrapper!.vm.chatMessage).toBe('four');
      expect(rows()).toHaveLength(3);
      composer.vm.$emit('edit-latest-queued');
      await nextTick();
      expect(wrapper!.vm.chatMessage).toBe('four');
      composer.vm.$emit('update:modelValue', '');
      for (let i = 0; i < 2; i++) {
        rows()[1]!.findAllComponents({ name: 'Button' }).at(-1)!.vm.$emit('click');
        await nextTick();
      }
      expect(rows().map((row) => row.get('span').text())).toEqual(['edited next']);
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      gate.resolve();
    }
    await waitFor(() => expect(wrapper!.vm.chatLoading).toBe(false));
    await flushPromises();
    expect(spy).toHaveBeenCalledTimes(2);
    expect(spy.mock.calls[1]?.[0]).toMatchObject({
      content: 'edited next',
      selectedEntities: [],
      attachments: [],
    });
    expect(flow.requests.filter(([method]) => method === 'turn/start')).toHaveLength(2);
    expect(wrapper.find('[data-testid="queued-turn"]').exists()).toBe(false);
  } finally {
    wrapper?.unmount();
    await flow.close();
  }
}, 30000);
