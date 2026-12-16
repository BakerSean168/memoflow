import { installAiUiHost } from '@ai-ui-test-host/di/ai-ui-host';
installAiUiHost();
import { computed, defineComponent, h, ref } from 'vue';
import { mount } from '@vue/test-utils';
import { createI18n } from 'vue-i18n';
import { createMemoryHistory, createRouter } from 'vue-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentRegistrySnapshotSchema } from '@memoflow/ai-contracts';
import type { AssistantRuntimeChoice } from '@memoflow/ai-contracts';
import enAI from '@ai-ui-test-host/locales/en-US/aiAssistant';
import enErrors from '@ai-ui-test-host/locales/en-US/errors';
import { useComposerModelSelection } from './useComposerModelSelection';
import type { useAIModelCatalog } from './useAIModelCatalog';

/**
 * In-thread Agent/model switch (#1325 slice 3), with T3 Code as the oracle.
 *
 * T3's `provider.switch` keeps the Thread and hands the new provider the history
 * it has not seen. On the client that means: an open conversation may select
 * another Agent, the host is told to switch (never to create a Thread), and the
 * local choice only moves after the host confirms.
 */

const toastError = vi.hoisted(() => vi.fn());
vi.mock('vue-sonner', () => ({
  toast: { warning: vi.fn(), error: toastError, success: vi.fn(), info: vi.fn() },
}));

const identity = 'desktop-profile-a';

function snapshot() {
  return AgentRegistrySnapshotSchema.parse({
    instances: [
      {
        instanceId: 'codex',
        driver: 'codex',
        name: 'Codex',
        accentColor: '#6469da',
        enabled: true,
        legacyConnectionId: 'connection-codex',
        revision: 1,
        createdAt: 1,
        updatedAt: 1,
      },
      {
        instanceId: 'claude',
        driver: 'claude',
        name: 'Claude Code',
        accentColor: '#6469da',
        enabled: true,
        legacyConnectionId: 'connection-claude',
        revision: 1,
        createdAt: 2,
        updatedAt: 2,
      },
    ],
    bindings: [],
  });
}

function mounted(
  options: {
    switchResult?: Record<string, unknown>;
    draft?: boolean;
    history?: boolean;
    bodies?: string[];
    livePair?: boolean;
  } = {},
) {
  const runtimeChoice = ref<AssistantRuntimeChoice>({
    runtimeKind: 'local_agent',
    connectionId: 'connection-codex',
    modelId: 'gpt-5',
  });
  const syncConversationSummary = vi.fn();
  const chatConversationId = ref(options.draft ? '' : 'conversation-1');
  const chatTimeline = ref(
    options.draft
      ? []
      : [
          { id: 'user-draft-123', role: 'user', status: 'success', content: 'first' },
          { id: '1', role: 'assistant', status: 'success', content: 'second' },
        ],
  );
  const registrySnapshot = ref(snapshot());
  const catalog = {
    snapshot: computed(() => registrySnapshot.value),
    entries: computed(() => ({
      codex: {
        instanceId: 'codex',
        agentKey: 'local:connection-codex',
        status: 'ready',
        models: [
          {
            key: 'gpt-5',
            agentKey: 'local:connection-codex',
            agentInstanceId: 'codex',
            providerId: 'connection-codex',
            providerName: 'Codex',
            modelId: 'gpt-5',
            modelName: 'GPT-5',
          },
        ],
      },
      claude: {
        instanceId: 'claude',
        agentKey: 'local:connection-claude',
        status: 'ready',
        models: [
          {
            key: 'sonnet',
            agentKey: 'local:connection-claude',
            agentInstanceId: 'claude',
            providerId: 'connection-claude',
            providerName: 'Claude Code',
            modelId: 'sonnet',
            modelName: 'Sonnet',
          },
        ],
      },
    })),
    loading: computed(() => false),
    providerCatalogs: computed(() => ({})),
    nativeStatuses: computed(() => ({})),
    refresh: vi.fn(async () => {}),
    ensureLoaded: vi.fn(async () => {}),
  } as unknown as ReturnType<typeof useAIModelCatalog>;
  const localAgent = {
    listConnections: vi.fn(async () => [
      {
        id: 'connection-codex',
        driver: 'codex',
        name: 'Codex',
        executablePath: 'codex',
        enabled: true,
        writeScopes: [],
        revision: 1,
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: 'connection-claude',
        driver: registrySnapshot.value.instances[1]!.driver,
        name: 'Claude Code',
        executablePath: 'claude',
        enabled: true,
        writeScopes: [],
        revision: 1,
        createdAt: 2,
        updatedAt: 2,
      },
    ]),
    cachedCatalogConnection: vi.fn(async () => null),
    switchConversation: vi.fn(async (_id: string, connectionId: string, modelId: string) => ({
      id: 'conversation-1',
      runtimeKind: 'local_agent' as const,
      connectionId,
      modelId,
      name: 'Shared',
      driver: connectionId === 'connection-claude' ? ('claude' as const) : ('codex' as const),
      createdAt: 1,
      updatedAt: 2,
      ...(options.switchResult ?? {}),
    })),
  };
  const agentRegistryClient = {
    list: vi.fn(async () => registrySnapshot.value),
    execute: vi.fn(),
  };
  const localChoices = {
    models: ref([]),
    defaultChoice: ref<AssistantRuntimeChoice>({ runtimeKind: 'builtin' }),
    connections: ref([]),
    refresh: vi.fn(async () => {}),
    probe: vi.fn(async () => {}),
  } as unknown as Parameters<typeof useComposerModelSelection>[0]['localChoices'];
  let composer: ReturnType<typeof useComposerModelSelection> | undefined;
  const Host = defineComponent({
    setup() {
      composer = useComposerModelSelection({
        readHandoffHistory: async (conversationId) =>
          options.history
            ? (options.bodies ?? ['first', 'second']).map((content, i) => ({
                id: String(i),
                conversationId,
                content,
                role: options.livePair && i === 1 ? ('assistant' as const) : ('user' as const),
                attachments: [],
                createdAt: i,
              }))
            : [],
        providers: ref([]) as never,
        loadProviders: async () => [],
        resolveIdentity: () => identity,
        catalog,
        localAgent: localAgent as never,
        agentRegistryClient: agentRegistryClient as never,
        chatSession: {
          syncConversationSummary,
          runtimeChoice,
          chatLoading: ref(false),
          chatConversationId,
          chatTimeline: chatTimeline as never,
        },
        localChoices,
        isWorkflowSelectionLocked: () => false,
      });
      return () => h('div');
    },
  });
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/', component: { render: () => null } }],
  });
  const wrapper = mount(Host, {
    global: {
      plugins: [
        router,
        createI18n({
          legacy: false,
          locale: 'en-US',
          messages: { 'en-US': { aiAssistant: enAI, errors: enErrors } },
        }),
      ],
    },
  });
  return {
    wrapper,
    composer: composer!,
    runtimeChoice,
    localAgent,
    agentRegistryClient,
    chatConversationId,
    registrySnapshot,
    syncConversationSummary,
  };
}

beforeEach(() => {
  localStorage.clear();
  toastError.mockClear();
});
afterEach(() => localStorage.clear());

describe('in-thread Agent and model switch', () => {
  it('switches directly with the exact visible pair, never a later item or repeated hidden question', async () => {
    const view = mounted({
      history: true,
      livePair: true,
      bodies: ['first', 'second', 'first', 'new row'],
    });
    await view.composer.switchWithHistory('sonnet', 'local:connection-claude');
    expect(view.composer.handoffPrompt.value).toBeNull();
    expect(view.localAgent.switchConversation).toHaveBeenCalledWith(
      'conversation-1',
      'connection-claude',
      'sonnet',
      [
        { id: '0', role: 'user', content: 'first' },
        { id: '1', role: 'assistant', content: 'second' },
      ],
      {
        owner: identity,
        conversationId: 'conversation-1',
        source: { id: 'connection-codex', modelId: 'gpt-5', revision: 1, createdAt: 1 },
        target: { id: 'connection-claude', modelId: 'sonnet', revision: 1, createdAt: 2 },
      },
    );
  });

  it('does not substitute unseen content or a changed instance during a direct switch', async () => {
    const view = mounted({ history: true, livePair: true, bodies: ['edited', 'changed'] });
    await view.composer.switchWithHistory('sonnet', 'local:connection-claude');
    expect(view.localAgent.switchConversation).not.toHaveBeenCalled();
    expect(toastError).toHaveBeenCalledWith(enAI.composer.handoffChanged);
    const stale = mounted({ history: true, livePair: true });
    const pending = stale.composer.switchWithHistory('sonnet', 'local:connection-claude');
    stale.registrySnapshot.value.instances[1]!.revision++;
    await pending;
    expect(stale.localAgent.switchConversation).not.toHaveBeenCalled();
  });

  it('does not infer permission from choosing a model option', async () => {
    const view = mounted({ history: true, livePair: true });
    const pending = view.composer.selectComposerModel('sonnet', 'local:connection-claude', {
      kind: 'serviceTier',
      value: 'fast',
    });
    await vi.waitFor(() => expect(view.composer.handoffPrompt.value).not.toBeNull());
    expect(view.localAgent.switchConversation).not.toHaveBeenCalled();
    view.composer.finishHandoff(null);
    await pending;
    expect(view.localAgent.switchConversation).not.toHaveBeenCalled();
  });

  it('prepares bounded ordinary history but does not switch until confirmation', async () => {
    const bodies = [...Array.from({ length: 15 }, (_, i) => 'turn ' + i), 'password: private'];
    const view = mounted({ history: true, bodies });
    const pending = view.composer.selectComposerModel('sonnet', 'local:connection-claude');
    await vi.waitFor(() => expect(view.composer.handoffPrompt.value).not.toBeNull());
    const prompt = view.composer.handoffPrompt.value!;
    expect(prompt.messages).toHaveLength(15);
    expect(prompt.recommendedIds).toEqual([
      '0',
      '4',
      '5',
      '6',
      '7',
      '8',
      '9',
      '10',
      '11',
      '12',
      '13',
      '14',
    ]);
    expect(view.localAgent.switchConversation).not.toHaveBeenCalled();
    view.composer.finishHandoff(prompt.recommendedIds);
    await pending;
    expect(view.localAgent.switchConversation).toHaveBeenCalledWith(
      'conversation-1',
      'connection-claude',
      'sonnet',
      prompt.recommendedIds.map((id) => ({ id, role: 'user', content: 'turn ' + id })),
    );
  });

  it('requests full continuation separately from selected history for matching drivers', async () => {
    const view = mounted({ history: true });
    view.registrySnapshot.value.instances[1]!.driver = 'codex';
    const pending = view.composer.selectComposerModel('sonnet', 'local:connection-claude');
    await vi.waitFor(() => expect(view.composer.handoffPrompt.value?.allowResume).toBe(true));
    view.composer.finishHandoff('resume');
    await pending;
    expect(view.localAgent.switchConversation).toHaveBeenCalledWith(
      'conversation-1',
      'connection-claude',
      'sonnet',
      [],
      expect.objectContaining({ resumeNative: true, owner: identity }),
    );
  });

  it('can switch without sharing the preselected history', async () => {
    const view = mounted({ history: true });
    const pending = view.composer.selectComposerModel('sonnet', 'local:connection-claude');
    await vi.waitFor(() => expect(view.composer.handoffPrompt.value).not.toBeNull());
    expect(view.composer.handoffPrompt.value?.allowResume).toBe(false);
    view.composer.finishHandoff([]);
    await pending;
    expect(view.localAgent.switchConversation).toHaveBeenCalledWith(
      'conversation-1',
      'connection-claude',
      'sonnet',
    );
  });

  it('waits for explicit text selection, supports cancel, and shares only checked messages', async () => {
    const view = mounted({ history: true });
    const choose = () => view.composer.selectComposerModel('sonnet', 'local:connection-claude');
    const cancelled = choose();
    await vi.waitFor(() => expect(view.composer.handoffPrompt.value?.messages).toHaveLength(2));
    view.composer.finishHandoff(null);
    await cancelled;
    expect(view.localAgent.switchConversation).not.toHaveBeenCalled();
    const accepted = choose();
    await vi.waitFor(() => expect(view.composer.handoffPrompt.value).not.toBeNull());
    view.composer.finishHandoff(['1']);
    await accepted;
    expect(view.localAgent.switchConversation).toHaveBeenCalledWith(
      'conversation-1',
      'connection-claude',
      'sonnet',
      [{ id: '1', role: 'user', content: 'second' }],
    );
  });

  it('does not block another Agent while a conversation is open', () => {
    const view = mounted();
    // T3 switches providers inside the thread, so a different Agent is a valid
    // target; only a busy turn or a pending selection blocks.
    expect(view.composer.composerSwitchBlockedReason('local:connection-claude')).toBeUndefined();
    expect(view.composer.composerSwitchBlockedReason('local:connection-codex')).toBeUndefined();
  });

  it('switches the open conversation in place instead of starting a new one', async () => {
    const view = mounted({ switchResult: { version: 3, name: 'From host' } });
    await view.composer.selectComposerModel('sonnet', 'local:connection-claude');
    // The host was told to switch the existing conversation, not to create one.
    expect(view.localAgent.switchConversation).toHaveBeenCalledWith(
      'conversation-1',
      'connection-claude',
      'sonnet',
    );
    expect(view.runtimeChoice.value).toEqual({
      runtimeKind: 'local_agent',
      connectionId: 'connection-claude',
      modelId: 'sonnet',
    });
    expect(view.syncConversationSummary).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'conversation-1',
        name: 'From host',
        version: 3,
        connectionId: 'connection-claude',
        modelId: 'sonnet',
      }),
    );
  });

  it('projects a confirmed switch into its original sidebar row after navigating away', async () => {
    const view = mounted();
    const switchOnHost = view.localAgent.switchConversation.getMockImplementation()!;
    view.localAgent.switchConversation.mockImplementationOnce(async (...args) => {
      const summary = await switchOnHost(...args);
      view.chatConversationId.value = 'conversation-2';
      return summary;
    });
    await view.composer.selectComposerModel('sonnet', 'local:connection-claude');
    expect(view.syncConversationSummary).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'conversation-1',
        connectionId: 'connection-claude',
        modelId: 'sonnet',
      }),
    );
    expect(view.runtimeChoice.value).toMatchObject({
      connectionId: 'connection-codex',
      modelId: 'gpt-5',
    });
  });

  it('keeps the previous selection when the host refuses the switch', async () => {
    const view = mounted();
    view.localAgent.switchConversation.mockRejectedValueOnce(new Error('active turn'));
    await view.composer.selectComposerModel('sonnet', 'local:connection-claude');
    expect(view.runtimeChoice.value).toEqual({
      runtimeKind: 'local_agent',
      connectionId: 'connection-codex',
      modelId: 'gpt-5',
    });
    expect(view.syncConversationSummary).not.toHaveBeenCalled();
    expect(toastError).toHaveBeenCalled();
  });

  it('still selects without switching when no conversation exists yet', async () => {
    // A draft composer has no Thread to switch: the choice is committed locally
    // and the first send creates the conversation on the chosen Agent.
    const draft = mounted({ draft: true });
    await draft.composer.selectComposerModel('sonnet', 'local:connection-claude');
    expect(draft.localAgent.switchConversation).not.toHaveBeenCalled();
    expect(draft.syncConversationSummary).not.toHaveBeenCalled();
    expect(draft.runtimeChoice.value).toEqual({
      runtimeKind: 'local_agent',
      connectionId: 'connection-claude',
      modelId: 'sonnet',
    });
  });
});
