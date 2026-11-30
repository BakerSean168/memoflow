import { installAiUiHost } from '@ai-ui-test-host/di/ai-ui-host';
installAiUiHost();
import { defineComponent, h, nextTick, ref, type Ref } from 'vue';
import { mount } from '@vue/test-utils';
import { createI18n } from 'vue-i18n';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AssistantRuntimeEvent, AssistantRuntimeItemView } from '@memoflow/ai-contracts';
import { useAssistantStream } from './useAssistantStream';
import {
  computeRunElapsedMs,
  deriveChatTimelineRows,
  getItemRunTiming,
  projectAgentActivity,
} from './agentActivity';
import { useConversationProjection } from './useConversationProjection';
import type { ChatModelOption, ChatAskUserRequest, ChatItem } from './types';

const toastMocks = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock('vue-sonner', () => ({ toast: toastMocks }));

const i18n = createI18n({
  legacy: false,
  locale: 'en-US',
  messages: {
    'en-US': {
      common: { unknown: 'Unknown', operationFailed: 'Operation failed' },
      aiAssistant: {
        chatPage: {
          tools: {
            stale: 'This decision is stale or already settled.',
            transportError: 'Could not send the decision. Try again.',
          },
        },
        dialogs: { chat: { sendFailed: 'Send failed' } },
      },
    },
  },
});

const CONVERSATION_ID = 'conversation-1';
const RUN_ID = 'run-1';
const TOOL_CALL_ID = 'ask-1';

const MODEL: ChatModelOption = {
  key: 'provider-1::model-1',
  providerId: 'provider-1',
  providerName: 'Main provider',
  modelId: 'model-1',
  modelName: 'Model 1',
};

function assistantRunStarted(): AssistantRuntimeEvent {
  return {
    type: 'assistant.run.started',
    eventId: 'e0',
    runId: RUN_ID,
    conversationId: CONVERSATION_ID,
    sequence: 0,
    createdAt: Date.now(),
    data: { modelId: 'model-1', providerId: 'provider-1' },
  } as AssistantRuntimeEvent;
}

function askUserEvent(): AssistantRuntimeEvent {
  return {
    type: 'assistant.ask_user.required',
    eventId: 'e1',
    runId: RUN_ID,
    conversationId: CONVERSATION_ID,
    sequence: 1,
    createdAt: Date.now(),
    data: {
      toolCallId: TOOL_CALL_ID,
      question: 'Pick one',
      options: [{ label: 'A' }, { label: 'B' }],
    },
  } as AssistantRuntimeEvent;
}

function createHarness() {
  const timeline = ref<ChatItem[]>([]);
  const runtime = {
    streamMessage: vi.fn(
      async (_command: unknown, handlers: { onEvent?: (event: AssistantRuntimeEvent) => void }) => {
        handlers.onEvent?.(assistantRunStarted());
        handlers.onEvent?.(askUserEvent());
      },
    ),
    decideToolApproval: vi.fn(async () => true),
    answerToolSuspension: vi.fn(async () => true),
    listAskUserSuspensions: vi.fn(async () => []),
  };
  const conversation = {
    runtimeChoice: ref({
      runtimeKind: 'builtin' as const,
      providerId: 'provider-1',
      modelId: 'model-1',
    }),
    chatConversationId: ref(CONVERSATION_ID),
    chatTimeline: timeline,
    lastRuntimeUsage: ref(null),
    ensureConversationCreated: vi.fn(async () => CONVERSATION_ID),
    refreshRuntimeUsage: vi.fn(async () => undefined),
    refreshRuntimeHistory: vi.fn(async () => undefined),
    invalidateRuntimeHistory: vi.fn(),
    markConversationActivity: vi.fn(),
    generateConversationTitle: vi.fn(async () => undefined),
    loadConversationList: vi.fn(async () => undefined),
  } satisfies Parameters<typeof useAssistantStream>[0]['conversation'];
  const composer = {
    composerAttachments: ref([]),
    attachmentIntakePending: ref(false),
    clearComposerTurnState: vi.fn(),
    selectedEntities: vi.fn(() => []),
  };
  const options = {
    service: {},
    runtime,
    usageRuntime: {},
    surface: 'web',
    getDefaultConversationName: () => 'New chat',
  } as unknown as Parameters<typeof useAssistantStream>[0]['options'];

  let stream!: ReturnType<typeof useAssistantStream>;
  mount(
    defineComponent({
      setup() {
        stream = useAssistantStream({
          options,
          chatMessage: ref('hello'),
          conversation,
          composer: composer as never,
        });
        return () => h('div');
      },
    }),
    { global: { plugins: [i18n] } },
  );
  return {
    timeline: timeline as Ref<ChatItem[]>,
    runtime,
    stream,
    conversation,
    options,
  };
}

function pendingRequest(timeline: Ref<ChatItem[]>): ChatAskUserRequest | undefined {
  return timeline.value.flatMap((item) => item.askUserRequests ?? [])[0];
}

describe('useAssistantStream ask_user lifecycle', () => {
  beforeEach(() => vi.clearAllMocks());

  it('settles an unexpectedly closed stream without leaving an active animation', async () => {
    const { timeline, runtime, stream } = createHarness();
    runtime.streamMessage.mockImplementation(async (_command, handlers) => {
      handlers.onEvent?.(assistantRunStarted());
    });
    await stream.handleSendChat({} as never, MODEL, 'New chat', () => undefined);
    expect(timeline.value.find((item) => item.role === 'assistant')?.status).toBe('interrupted');
  });

  it('projects native tool updates immediately and stops activity on cancellation', async () => {
    const { timeline, runtime, stream } = createHarness();
    runtime.streamMessage.mockImplementation(async (_command, handlers) => {
      handlers.onEvent?.(assistantRunStarted());
      for (const state of ['running', 'completed'] as const) {
        handlers.onEvent?.({
          ...assistantRunStarted(),
          type: 'assistant.activity',
          data: {
            activityType: 'native_tool',
            toolCallId: 'native-1',
            label: 'commandExecution',
            state,
          },
        });
        const assistant = timeline.value.find((item) => item.role === 'assistant')!;
        expect(assistant.activityUpdatedAt).toEqual(expect.any(Number));
        expect(projectAgentActivity(assistant).records[0]).toMatchObject({
          name: 'commandExecution',
          state,
        });
      }
      handlers.onEvent?.({ ...assistantRunStarted(), type: 'assistant.run.cancelled', data: {} });
      const assistant = timeline.value.find((item) => item.role === 'assistant')!;
      expect(projectAgentActivity(assistant)).toMatchObject({ active: false, phase: 'cancelled' });
    });
    await stream.handleSendChat({} as never, MODEL, 'New chat', () => undefined);
    expect(timeline.value.find((item) => item.role === 'assistant')?.nativeActivities).toEqual([
      {
        activityType: 'native_tool',
        toolCallId: 'native-1',
        label: 'commandExecution',
        state: 'completed',
      },
    ]);
  });

  it('consumes B3a reasoning and safe detail separately from reply text, including history replay', async () => {
    const { timeline, runtime, stream, options } = createHarness();
    runtime.streamMessage.mockImplementation(async (_command, handlers) => {
      handlers.onEvent?.(assistantRunStarted());
      handlers.onEvent?.({
        ...assistantRunStarted(),
        type: 'assistant.reasoning.delta',
        data: { content: 'Check **notes** first.' },
      });
      handlers.onEvent?.({
        ...assistantRunStarted(),
        type: 'assistant.activity',
        data: {
          activityType: 'tool',
          toolCallId: 'search-1',
          toolName: 'knowledge_search',
          state: 'completed',
          category: 'read',
          risk: 'low',
          detail: { kind: 'result', resultCount: 0 },
        },
      });
      const assistant = timeline.value.find((item) => item.role === 'assistant')!;
      expect(assistant.content).toBe('');
      expect(assistant.reasoning).toBe('Check **notes** first.');
      expect(projectAgentActivity(assistant).records).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ reasoning: 'Check **notes** first.' }),
          expect.objectContaining({ detail: { kind: 'result', resultCount: 0 } }),
        ]),
      );
      for (let index = 0; index < 5; index++)
        handlers.onEvent?.({
          ...assistantRunStarted(),
          type: 'assistant.reasoning.delta',
          data: { content: 'x'.repeat(4000) },
        });
      expect(assistant.reasoning).toHaveLength(16384);
      expect(assistant.reasoningTruncated).toBe(true);
    });
    await stream.handleSendChat({} as never, MODEL, 'New chat', () => undefined);
    let projection!: ReturnType<typeof useConversationProjection>;
    const host = mount(
      defineComponent({
        setup() {
          projection = useConversationProjection({
            options,
            abortActiveStream: () => undefined,
            clearComposerContext: () => undefined,
            startNewConversation: () => undefined,
          });
          return () => h('div');
        },
      }),
      { global: { plugins: [i18n] } },
    );
    const replay = projection.normalizeChatItem(
      {
        id: 'replayed',
        role: 'assistant',
        content: 'No notes found.',
        reasoning: 'Check **notes** first.',
        reasoningTruncated: true,
        toolActivities: [
          {
            toolCallId: 'search-1',
            toolName: 'knowledge_search',
            state: 'completed',
            detail: { kind: 'result', resultCount: 0 },
          },
        ],
      },
      0,
    );
    expect(replay.reasoning).toBe('Check **notes** first.');
    expect(replay.reasoningTruncated).toBe(true);
    expect(projectAgentActivity(replay).records.at(-1)?.detail).toEqual({
      kind: 'result',
      resultCount: 0,
    });
    expect(projection.normalizeChatItem({ content: 'Old reply' }, 1).reasoning).toBeUndefined();
    expect(projection.normalizeChatItem({ reasoning: '  ' }, 2).reasoning).toBeUndefined();
    host.unmount();
  });

  it('projects native items by identity and keeps ordered replay after reload', async () => {
    const { timeline, runtime, stream, options } = createHarness();
    const completedItems: AssistantRuntimeItemView[] = [
      {
        itemId: `${RUN_ID}:msg_c`,
        runId: RUN_ID,
        providerItemId: 'msg_c',
        ordinal: 0,
        kind: 'assistant_text',
        phase: 'commentary',
        status: 'completed',
        content: 'Searching.',
      },
      {
        itemId: `${RUN_ID}:ws_1`,
        runId: RUN_ID,
        providerItemId: 'ws_1',
        ordinal: 1,
        kind: 'web_search',
        phase: 'unknown',
        status: 'completed',
        content: '',
        detail: { kind: 'search', query: 'AI chips', resultCount: 2 },
      },
      {
        itemId: `${RUN_ID}:msg_p`,
        runId: RUN_ID,
        providerItemId: 'msg_p',
        ordinal: 2,
        kind: 'assistant_text',
        phase: 'partial_answer',
        status: 'completed',
        content: 'Partial answer',
      },
      {
        itemId: `${RUN_ID}:msg_f`,
        runId: RUN_ID,
        providerItemId: 'msg_f',
        ordinal: 3,
        kind: 'assistant_text',
        phase: 'final_answer',
        status: 'completed',
        content: 'Final answer!',
      },
    ];
    runtime.streamMessage.mockImplementation(async (_command, handlers) => {
      handlers.onEvent?.(assistantRunStarted());
      handlers.onEvent?.({
        ...assistantRunStarted(),
        type: 'assistant.message.delta',
        data: {
          content: 'Searching.',
          item: {
            itemId: `${RUN_ID}:msg_c`,
            providerItemId: 'msg_c',
            ordinal: 0,
            kind: 'assistant_text',
            phase: 'commentary',
          },
        },
      });
      for (const state of ['running', 'completed'] as const)
        handlers.onEvent?.({
          ...assistantRunStarted(),
          type: 'assistant.activity',
          data: {
            activityType: 'native_tool',
            toolCallId: 'ws_1',
            label: 'webSearch',
            state,
            kind: 'web_search',
            phase: 'unknown',
            ordinal: 1,
            detail: { kind: 'search', query: 'AI chips', resultCount: 2 },
          },
        });
      handlers.onEvent?.({
        ...assistantRunStarted(),
        type: 'assistant.item.completed',
        data: { item: completedItems[0]! },
      });
      handlers.onEvent?.({
        ...assistantRunStarted(),
        type: 'assistant.item.completed',
        data: { item: completedItems[1]! },
      });
      handlers.onEvent?.({
        ...assistantRunStarted(),
        type: 'assistant.message.delta',
        data: {
          content: 'Partial answer',
          item: {
            itemId: `${RUN_ID}:msg_p`,
            providerItemId: 'msg_p',
            ordinal: 2,
            kind: 'assistant_text',
            phase: 'partial_answer',
          },
        },
      });
      handlers.onEvent?.({
        ...assistantRunStarted(),
        type: 'assistant.item.completed',
        data: { item: completedItems[2]! },
      });
      handlers.onEvent?.({
        ...assistantRunStarted(),
        type: 'assistant.message.delta',
        data: {
          content: 'Final answer!',
          item: {
            itemId: `${RUN_ID}:msg_f`,
            providerItemId: 'msg_f',
            ordinal: 3,
            kind: 'assistant_text',
            phase: 'final_answer',
          },
        },
      });
      handlers.onEvent?.({
        ...assistantRunStarted(),
        type: 'assistant.item.completed',
        data: { item: completedItems[3]! },
      });
      handlers.onEvent?.({
        ...assistantRunStarted(),
        type: 'assistant.run.completed',
        data: {
          // A whole-string body must never overwrite the per-item projection.
          content: 'wrong whole body',
          assistantMessageId: 'assistant-persisted',
          items: completedItems,
        },
      });
    });
    await stream.handleSendChat({} as never, MODEL, 'New chat', () => undefined);

    const assistant = timeline.value.find((item) => item.role === 'assistant')!;
    expect(assistant.id).toBe('assistant-persisted');
    expect(
      assistant.items?.map((item) => [item.providerItemId, item.phase, item.ordinal, item.status]),
    ).toEqual([
      ['msg_c', 'commentary', 0, 'completed'],
      ['ws_1', 'unknown', 1, 'completed'],
      ['msg_p', 'partial_answer', 2, 'completed'],
      ['msg_f', 'final_answer', 3, 'completed'],
    ]);
    expect(assistant.content).toBe('Searching.Partial answerFinal answer!');

    let projection!: ReturnType<typeof useConversationProjection>;
    const host = mount(
      defineComponent({
        setup() {
          projection = useConversationProjection({
            options,
            abortActiveStream: () => undefined,
            clearComposerContext: () => undefined,
            startNewConversation: () => undefined,
          });
          return () => h('div');
        },
      }),
      { global: { plugins: [i18n] } },
    );
    // Persisted rows may arrive in any physical order; projection must sort by ordinal.
    const replay = projection.normalizeChatItem(
      {
        id: 'assistant-persisted',
        role: 'assistant',
        content: 'Searching.Partial answerFinal answer!',
        items: [...completedItems].reverse(),
        localAgentSource: { connectionId: 'conn-1', modelId: 'model-1', runId: RUN_ID },
        runTiming: { runId: RUN_ID, startedAt: 1_000, completedAt: 9_000 },
      },
      0,
    );
    expect(replay.items?.map((item) => item.providerItemId)).toEqual([
      'msg_c',
      'ws_1',
      'msg_p',
      'msg_f',
    ]);
    // Legacy rows without items keep a single body and are never re-segmented.
    expect(
      projection.normalizeChatItem({ id: 'legacy', role: 'assistant', content: 'Old body' }, 1)
        .items,
    ).toBeUndefined();
    // A reload must reconstruct the exact same ordered row stream: same ids,
    // same fold, same terminal reply — not a merged or re-segmented body.
    const liveRows = deriveChatTimelineRows({ timeline: [assistant] });
    const reloadedRows = deriveChatTimelineRows({ timeline: [replay] });
    expect(reloadedRows.map((row) => [row.kind, row.id])).toEqual(
      liveRows.map((row) => [row.kind, row.id]),
    );
    expect(
      reloadedRows
        .filter((row) => row.kind === 'assistant-message')
        .map((row) => (row.kind === 'assistant-message' ? row.item.content : '')),
    ).toEqual(['Final answer!']);
    host.unmount();
  });

  it('retains the latest tools when a long run reaches the bounded history limit', async () => {
    const { timeline, runtime, stream } = createHarness();
    runtime.streamMessage.mockImplementation(async (_command, handlers) => {
      handlers.onEvent?.(assistantRunStarted());
      handlers.onEvent?.({
        ...assistantRunStarted(),
        type: 'assistant.reasoning.delta',
        data: { content: 'Keep the thought when tool history reaches its bound.' },
      });
      for (let index = 0; index < 257; index++) {
        handlers.onEvent?.({
          ...assistantRunStarted(),
          type: 'assistant.activity',
          data: {
            activityType: 'tool',
            toolCallId: `call-${index}`,
            toolName: 'knowledge_search',
            category: 'read',
            risk: 'low',
            state: 'completed',
          },
        });
      }
    });
    await stream.handleSendChat({} as never, MODEL, 'New chat', () => undefined);
    const records = timeline.value.find((item) => item.role === 'assistant')!.toolActivities!;
    expect(records).toHaveLength(256);
    expect(records.at(-1)?.toolCallId).toBe('call-256');
    expect(
      projectAgentActivity(timeline.value.find((item) => item.role === 'assistant')!).records[0]
        ?.reasoning,
    ).toBe('Keep the thought when tool history reaches its bound.');
  });

  it('keeps cancellation terminal when late deltas and activity arrive', async () => {
    const { timeline, runtime, stream } = createHarness();
    runtime.streamMessage.mockImplementation(async (_command, handlers) => {
      handlers.onEvent?.(assistantRunStarted());
      handlers.onEvent?.({ ...assistantRunStarted(), type: 'assistant.run.cancelled', data: {} });
      handlers.onEvent?.({
        ...assistantRunStarted(),
        type: 'assistant.message.delta',
        data: { content: 'late output' },
      });
      handlers.onEvent?.({
        ...assistantRunStarted(),
        type: 'assistant.activity',
        data: {
          activityType: 'native_tool',
          toolCallId: 'late',
          label: 'execute',
          state: 'running',
        },
      });
    });
    await stream.handleSendChat({} as never, MODEL, 'New chat', () => undefined);
    expect(timeline.value.find((item) => item.role === 'assistant')).toMatchObject({
      status: 'aborted',
      content: '',
    });
  });

  it('keeps completed tool activity after the live turn releases', async () => {
    const { timeline, runtime, stream } = createHarness();
    runtime.streamMessage.mockImplementation(async (_command, handlers) => {
      handlers.onEvent?.(assistantRunStarted());
      for (const [index, state] of (['running', 'failed'] as const).entries()) {
        handlers.onEvent?.({
          ...assistantRunStarted(),
          type: 'assistant.activity',
          sequence: index + 1,
          eventId: `activity-${index}`,
          data: {
            activityType: 'tool',
            toolCallId: 'call',
            toolName: 'routine_create',
            category: 'edit',
            risk: 'high',
            state,
          },
        });
      }
    });
    await stream.handleSendChat({} as never, MODEL, 'New chat', () => undefined);
    const records = timeline.value.flatMap((item) => item.toolActivities ?? []);
    expect(records).toEqual([{ toolCallId: 'call', toolName: 'routine_create', state: 'failed' }]);
    expect(timeline.value.some((item) => item.toolActivity)).toBe(false);
  });

  it('keeps a recovered approval pending when the composer releases and rejects retained foreign cards', async () => {
    const { timeline, runtime, stream, conversation } = createHarness();
    timeline.value.push({
      id: 'parked',
      role: 'assistant',
      content: '',
      status: 'success',
      approvals: [
        {
          runId: 'parked',
          conversationId: CONVERSATION_ID,
          toolCallId: 'write',
          toolName: 'routine_create',
          category: 'edit',
          risk: 'high',
          status: 'pending',
          parked: true,
        },
      ],
    });
    const approval = timeline.value[0]!.approvals![0]!;
    stream.abortActiveStream();
    expect(approval.status).toBe('pending');
    runtime.decideToolApproval.mockRejectedValueOnce(new Error('transport'));
    await stream.decideToolApproval(approval, 'approve');
    expect(approval.status).toBe('unknown');
    expect(approval.errorMessage).toBeTruthy();
    await stream.decideToolApproval(approval, 'approve');
    expect(runtime.decideToolApproval).toHaveBeenCalledTimes(1);
    conversation.chatConversationId.value = 'other';
    await stream.decideToolApproval(approval, 'approve');
    expect(runtime.decideToolApproval).toHaveBeenCalledTimes(1);
  });

  it('settles a parked decision acknowledged during a new turn and refreshes after its release', async () => {
    const { timeline, runtime, stream, conversation } = createHarness();
    timeline.value.push({
      id: 'parked',
      role: 'assistant',
      content: '',
      status: 'success',
      approvals: [
        {
          runId: 'parked',
          conversationId: CONVERSATION_ID,
          toolCallId: 'write',
          toolName: 'routine_create',
          category: 'edit',
          risk: 'high',
          status: 'pending',
          parked: true,
        },
      ],
    });
    const approval = timeline.value[0]!.approvals![0]!;
    let acknowledge!: (accepted: boolean) => void;
    runtime.decideToolApproval.mockImplementation(
      () =>
        new Promise((resolve) => {
          acknowledge = resolve;
        }),
    );
    const deciding = stream.decideToolApproval(approval, 'approve');
    let release!: () => void;
    runtime.streamMessage.mockImplementation(
      async () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const sending = stream.handleSendChat({} as never, MODEL, 'New chat', () => undefined);
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    acknowledge(true);
    await deciding;
    expect(approval.status).toBe('approved');
    expect(conversation.refreshRuntimeHistory).not.toHaveBeenCalled();
    release();
    await sending;
    expect(conversation.refreshRuntimeHistory).toHaveBeenCalledWith(CONVERSATION_ID, {
      preserveAcceptedDecision: true,
    });
  });

  it('forwards an answer for a pending question after the suspended turn released the composer', async () => {
    const { stream, runtime, timeline, conversation } = createHarness();
    await stream.handleSendChat({} as never, MODEL, 'New chat', () => undefined);
    await nextTick();

    const request = pendingRequest(timeline);
    expect(request).toBeDefined();
    expect(request!.status).toBe('pending');
    // The suspended turn released the composer; it must not orphan the pending question.
    expect(stream.chatLoading.value).toBe(false);
    expect(conversation.markConversationActivity).toHaveBeenCalledWith(CONVERSATION_ID);
    expect(conversation.loadConversationList).toHaveBeenCalledOnce();

    await stream.answerAskUser(request!, 'A');
    expect(runtime.answerToolSuspension).toHaveBeenCalledWith({
      type: 'tool_answer',
      action: 'answer',
      conversationId: CONVERSATION_ID,
      runId: RUN_ID,
      toolCallId: TOOL_CALL_ID,
      answer: 'A',
    });
    expect(conversation.refreshRuntimeHistory).toHaveBeenCalledWith(CONVERSATION_ID, {
      preserveAcceptedDecision: true,
    });
    expect(request!.status).toBe('answered');
  });

  it('permits a restored pending question to be answered without a live stream run', async () => {
    const { stream, runtime, timeline, conversation } = createHarness();
    const request: ChatAskUserRequest = {
      toolCallId: TOOL_CALL_ID,
      question: 'Pick one',
      options: [{ label: 'A' }],
      runId: RUN_ID,
      conversationId: CONVERSATION_ID,
      status: 'pending',
    };
    timeline.value = [
      {
        id: 'ask-user-restored',
        role: 'assistant',
        content: '',
        status: 'success',
        askUserRequests: [request],
      },
    ];
    await stream.answerAskUser(request, 'A');
    expect(runtime.answerToolSuspension).toHaveBeenCalledTimes(1);
    expect(request.status).toBe('answered');
    expect(conversation.refreshRuntimeHistory).toHaveBeenCalledWith(CONVERSATION_ID, {
      preserveAcceptedDecision: true,
    });
  });

  it('captures server event run timing excluding approval pauses and preserves timing across history refresh', async () => {
    const timeline = ref<ChatItem[]>([]);
    const runtime = {
      streamMessage: vi.fn(
        async (
          _command: unknown,
          handlers: { onEvent?: (event: AssistantRuntimeEvent) => void },
        ) => {
          handlers.onEvent?.({ ...assistantRunStarted(), createdAt: 10_000, sequence: 1 });
          // Duplicate started must not reset startedAt.
          handlers.onEvent?.({ ...assistantRunStarted(), createdAt: 11_000, sequence: 2 });
          handlers.onEvent?.({
            ...assistantRunStarted(),
            type: 'assistant.approval.required',
            createdAt: 12_000,
            sequence: 3,
            data: {
              toolCallId: 'tool-write',
              toolName: 'routine_create',
              category: 'edit',
              risk: 'high',
            },
          });
          handlers.onEvent?.({
            ...assistantRunStarted(),
            type: 'assistant.approval.resolved',
            createdAt: 17_000,
            sequence: 4,
            data: {
              toolCallId: 'tool-write',
              resolution: 'approved',
            },
          });
          handlers.onEvent?.({
            ...assistantRunStarted(),
            type: 'assistant.run.completed',
            createdAt: 20_500,
            sequence: 5,
            data: {
              content: 'Done!',
              assistantMessageId: 'persisted-assistant-1',
            },
          });
        },
      ),
      listMessages: vi.fn(async () => ({
        conversationId: CONVERSATION_ID,
        messages: [
          {
            id: 'persisted-user-1',
            conversationId: CONVERSATION_ID,
            role: 'user' as const,
            content: 'hello',
            attachments: [],
            createdAt: 9_000,
          },
          {
            id: 'persisted-assistant-1',
            conversationId: CONVERSATION_ID,
            role: 'assistant' as const,
            content: 'Done!',
            attachments: [],
            createdAt: 20_500,
          },
        ],
      })),
      decideToolApproval: vi.fn(async () => true),
      answerToolSuspension: vi.fn(async () => true),
      listAskUserSuspensions: vi.fn(async () => []),
    };

    const options = {
      service: {},
      runtime,
      usageRuntime: {
        get: vi.fn(async () => ({ promptTokens: 1, completionTokens: 1, totalTokens: 2 })),
      },
      surface: 'web',
      getDefaultConversationName: () => 'New chat',
    } as unknown as Parameters<typeof useAssistantStream>[0]['options'];
    const composer = {
      composerAttachments: ref([]),
      attachmentIntakePending: ref(false),
      clearComposerTurnState: vi.fn(),
      selectedEntities: vi.fn(() => []),
    };

    let projection!: ReturnType<typeof useConversationProjection>;
    let stream!: ReturnType<typeof useAssistantStream>;
    mount(
      defineComponent({
        setup() {
          projection = useConversationProjection({
            options,
            abortActiveStream: () => stream.abortActiveStream(),
            clearComposerContext: () => undefined,
            startNewConversation: () => undefined,
          });
          projection.chatConversationId.value = CONVERSATION_ID;
          stream = useAssistantStream({
            options,
            chatMessage: ref('hello'),
            conversation: projection,
            composer: composer as never,
          });
          return () => h('div');
        },
      }),
      { global: { plugins: [i18n] } },
    );

    await stream.handleSendChat({} as never, MODEL, 'New chat', () => undefined);
    const liveAssistant = projection.chatTimeline.value.find(
      (entry) => entry.role === 'assistant',
    )!;
    expect(computeRunElapsedMs(getItemRunTiming(liveAssistant))).toBe(5_500);

    // Simulate switching away and back / refreshing history without backend runTiming persistence.
    await projection.refreshRuntimeHistory(CONVERSATION_ID);
    const reloadedAssistant = projection.chatTimeline.value.find(
      (entry) => entry.id === 'persisted-assistant-1',
    )!;
    expect(computeRunElapsedMs(getItemRunTiming(reloadedAssistant))).toBe(5_500);
  });

  it('does not fabricate completion timing when a stream terminates unexpectedly', async () => {
    const { timeline, runtime, stream } = createHarness();
    runtime.streamMessage.mockImplementation(async (_command, handlers) => {
      handlers.onEvent?.({ ...assistantRunStarted(), createdAt: 5_000 });
    });
    await stream.handleSendChat({} as never, MODEL, 'New chat', () => undefined);
    const assistant = timeline.value.find((item) => item.role === 'assistant')!;
    expect(assistant.status).toBe('interrupted');
    expect(computeRunElapsedMs(getItemRunTiming(assistant))).toBeNull();
  });
});
