import { installAiUiHost } from '@ai-ui-test-host/di/ai-ui-host';
installAiUiHost();
import { defineComponent, h, nextTick, ref, type Ref } from 'vue';
import { mount } from '@vue/test-utils';
import { createI18n } from 'vue-i18n';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AssistantRuntimeEvent, AssistantRuntimeItemView } from '@memoflow/ai-contracts';
import { useAssistantStream } from './useAssistantStream';
import { computeRunElapsedMs, getItemRunTiming } from './agentActivity';
import { deriveChatTimelineRowsFromItems } from '../t3-parity/chat-items-to-timeline';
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
        composer: {
          queueAnswerFirst: 'Answer the question to edit queued messages',
        },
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

function createHarness(queueIdentity?: () => string) {
  const chatMessage = ref('hello');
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
    composerContextEntities: ref([]),
    attachmentIntakePending: ref(false),
    clearComposerTurnState: vi.fn(),
    selectedEntities: vi.fn(() => []),
  };
  const options = {
    service: {},
    queueIdentity,
    runtime,
    usageRuntime: {},
    surface: 'web',
    getDefaultConversationName: () => 'New chat',
  } as unknown as Parameters<typeof useAssistantStream>[0]['options'];

  let stream!: ReturnType<typeof useAssistantStream>;
  const wrapper = mount(
    defineComponent({
      setup() {
        stream = useAssistantStream({
          options,
          chatMessage,
          conversation,
          composer: composer as never,
        });
        return () => h('div');
      },
    }),
    { global: { plugins: [i18n] } },
  );
  return {
    wrapper,
    composer,
    chatMessage,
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

describe('memory delivery', () => {
  it.each(['failed', 'cancelled', 'completed'] as const)(
    'keeps the host receipt when the run is %s',
    async (outcome) => {
      const { timeline, runtime, stream } = createHarness();
      const memoryReceipt = {
        status: 'not_delivered',
        items: [{ status: 'omitted', reason: 'budget' }],
      };
      runtime.streamMessage.mockImplementation(async (_command, handlers) => {
        handlers.onEvent?.(assistantRunStarted());
        handlers.onEvent?.({
          ...assistantRunStarted(),
          type: `assistant.run.${outcome}`,
          data: { memoryReceipt, content: '', message: 'failed', code: 'FAILED' },
        } as AssistantRuntimeEvent);
      });
      await stream.handleSendChat({} as never, MODEL, 'New chat', () => undefined);
      expect(timeline.value.at(-1)?.memoryReceipt).toEqual(memoryReceipt);
    },
  );
});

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
        expect(assistant.nativeActivities?.[0]).toMatchObject({
          label: 'commandExecution',
          state,
        });
      }
      handlers.onEvent?.({ ...assistantRunStarted(), type: 'assistant.run.cancelled', data: {} });
      const assistant = timeline.value.find((item) => item.role === 'assistant')!;
      expect(assistant.status).toBe('cancelled');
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
      expect(assistant.reasoning).toBe('Check **notes** first.');
      expect(assistant.toolActivities).toEqual(
        expect.arrayContaining([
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
    expect(replay.toolActivities?.at(-1)?.detail).toEqual({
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
    const liveRows = deriveChatTimelineRowsFromItems({ timeline: [assistant] }).rows;
    const reloadedRows = deriveChatTimelineRowsFromItems({ timeline: [replay] }).rows;
    expect(reloadedRows.map((row) => [row.kind, row.id])).toEqual(
      liveRows.map((row) => [row.kind, row.id]),
    );
    expect(
      reloadedRows.filter((row) => row.kind === 'message').map((row) => row.message.text),
    ).toEqual(['Final answer!']);
    host.unmount();
  });

  it('replays the P0 research run into the same timeline rows before and after reload', async () => {
    const { timeline, runtime, stream, options } = createHarness();
    // The same provider run the P0 fixture records: commentary, public reasoning
    // summary, three web searches, a partial answer and the final answer.
    const texts = {
      commentary1: '我先去检索本周的 AI 芯片与开源模型新闻，确认来源后再整理成表格。',
      commentary2: '芯片侧信息已经够用，接下来补两块：开源模型发布情况和云厂商的计费变化。',
      partial:
        '阶段性结论：本周主线是推理成本下探。\n\n- AI 芯片：新推理芯片进入量产，单位推理成本预计下降约 15%。\n- 开源模型：7B 指令模型发布，端侧部署门槛降低。',
      final:
        '## 本周科技新闻速览\n\n本周三条主线都指向同一件事：推理更便宜、部署更轻。\n\n- [平台公告｜AI 芯片路线图更新](https://example.com/announcements/2026/11/ai-chip-roadmap)\n- [开源模型发布说明](https://example.com/blog/open-model-3)\n\n| 主题 | 关键进展 | 影响 |\n| --- | --- | --- |\n| AI 芯片 | 新一代推理芯片量产 | 推理成本预计下降 15% |\n| 开源模型 | 7B 指令模型发布 | 端侧部署门槛降低 |\n| 云厂商 | 推出按推理计费套餐 | 中小团队成本更可控 |\n\n如需，我可以把表格按厂商维度再拆细。',
    };
    const searches = [
      { id: 'ws_1150_search_1', query: '2026年11月 AI 芯片 推理 量产 新闻' },
      { id: 'ws_1150_search_2', query: '开源模型 7B 指令模型 发布 2026年11月' },
      { id: 'ws_1150_search_3', query: '云厂商 AI 推理 计费 套餐 2026年11月' },
    ];
    const item = (
      providerItemId: string,
      ordinal: number,
      kind: AssistantRuntimeItemView['kind'],
      phase: AssistantRuntimeItemView['phase'],
      content = '',
      detail?: AssistantRuntimeItemView['detail'],
    ): AssistantRuntimeItemView => ({
      itemId: `${RUN_ID}:${providerItemId}`,
      runId: RUN_ID,
      providerItemId,
      ordinal,
      kind,
      phase,
      status: 'completed',
      content,
      ...(detail ? { detail } : {}),
    });
    const completedItems: AssistantRuntimeItemView[] = [
      item('msg_1150_commentary_1', 0, 'assistant_text', 'commentary', texts.commentary1),
      item('rs_1150_plan', 1, 'reasoning_summary', 'unknown', '**规划检索顺序**'),
      item('ws_1150_search_1', 2, 'web_search', 'unknown', '', {
        kind: 'search',
        query: searches[0]!.query,
        resultCount: 2,
      }),
      item('msg_1150_commentary_2', 3, 'assistant_text', 'commentary', texts.commentary2),
      item('ws_1150_search_2', 4, 'web_search', 'unknown', '', {
        kind: 'search',
        query: searches[1]!.query,
        resultCount: 2,
      }),
      item('ws_1150_search_3', 5, 'web_search', 'unknown', '', {
        kind: 'search',
        query: searches[2]!.query,
        resultCount: 2,
      }),
      item('msg_1150_partial', 6, 'assistant_text', 'partial_answer', texts.partial),
      item('msg_1150_final', 7, 'assistant_text', 'final_answer', texts.final),
    ];
    const byId = new Map(completedItems.map((entry) => [entry.providerItemId, entry]));
    runtime.streamMessage.mockImplementation(async (_command, handlers) => {
      const emit = (event: AssistantRuntimeEvent) => handlers.onEvent?.(event);
      const completed = (providerItemId: string) =>
        emit({
          ...assistantRunStarted(),
          type: 'assistant.item.completed',
          data: { item: byId.get(providerItemId)! },
        });
      const streamText = (providerItemId: string, chunks: string[]) => {
        const target = byId.get(providerItemId)!;
        for (const content of chunks)
          emit({
            ...assistantRunStarted(),
            type: 'assistant.message.delta',
            data: {
              content,
              item: {
                itemId: target.itemId,
                providerItemId,
                ordinal: target.ordinal,
                kind: 'assistant_text',
                phase: target.phase,
              },
            },
          });
        completed(providerItemId);
      };
      emit(assistantRunStarted());
      streamText('msg_1150_commentary_1', [
        '我先去检索本周的 ',
        'AI 芯片与开源模型新闻，',
        '确认来源后再整理成表格。',
      ]);
      emit({
        ...assistantRunStarted(),
        type: 'assistant.reasoning.delta',
        data: {
          content: '\n先看芯片路线图，再看开源模型，最后汇总成中文表格。',
          itemId: byId.get('rs_1150_plan')!.itemId,
          providerItemId: 'rs_1150_plan',
          ordinal: 1,
        },
      });
      completed('rs_1150_plan');
      const search = (providerItemId: string) => {
        const target = byId.get(providerItemId)!;
        for (const state of ['running', 'completed'] as const)
          emit({
            ...assistantRunStarted(),
            type: 'assistant.activity',
            data: {
              activityType: 'native_tool',
              toolCallId: providerItemId,
              label: 'webSearch',
              state,
              kind: 'web_search',
              phase: 'unknown',
              ordinal: target.ordinal,
              ...(target.detail ? { detail: target.detail } : {}),
            },
          });
        completed(providerItemId);
      };
      search('ws_1150_search_1');
      streamText('msg_1150_commentary_2', [
        '芯片侧信息已经够用，',
        '接下来补两块：',
        '开源模型发布情况和云厂商的计费变化。',
      ]);
      search('ws_1150_search_2');
      search('ws_1150_search_3');
      streamText('msg_1150_partial', [
        '阶段性结论：本周主线是推理成本下探。\n\n',
        '- AI 芯片：新推理芯片进入量产，单位推理成本预计下降约 15%。\n',
        '- 开源模型：7B 指令模型发布，端侧部署门槛降低。',
      ]);
      streamText('msg_1150_final', [
        '## 本周科技新闻速览\n\n本周三条主线都指向同一件事：',
        '推理更便宜、部署更轻。\n\n- [平台公告｜AI 芯片路线图更新]',
        '(https://example.com/announcements/2026/11/ai-chip-roadmap)\n- [开源模型发布说明]',
        '(https://example.com/blog/open-model-3)\n\n| 主题 | 关键进展 | 影响 |\n| --- | --- | --- |\n',
        '| AI 芯片 | 新一代推理芯片量产 | 推理成本预计下降 15% |\n',
        '| 开源模型 | 7B 指令模型发布 | 端侧部署门槛降低 |\n| 云厂商 | 推出按推理计费套餐 | 中小团队成本更可控 |\n\n如需，我可以把表格按厂商维度再拆细。',
      ]);
      emit({
        ...assistantRunStarted(),
        type: 'assistant.run.completed',
        data: {
          content: completedItems
            .filter((entry) => entry.kind === 'assistant_text')
            .map((entry) => entry.content)
            .join(''),
          assistantMessageId: 'assistant-p0',
          items: completedItems,
        },
      });
    });
    await stream.handleSendChat({} as never, MODEL, 'New chat', () => undefined);

    const assistant = timeline.value.find((entry) => entry.role === 'assistant')!;
    expect(
      assistant.items?.map((entry) => [
        entry.providerItemId,
        entry.kind,
        entry.phase,
        entry.ordinal,
        entry.status,
      ]),
    ).toEqual([
      ['msg_1150_commentary_1', 'assistant_text', 'commentary', 0, 'completed'],
      ['rs_1150_plan', 'reasoning_summary', 'unknown', 1, 'completed'],
      ['ws_1150_search_1', 'web_search', 'unknown', 2, 'completed'],
      ['msg_1150_commentary_2', 'assistant_text', 'commentary', 3, 'completed'],
      ['ws_1150_search_2', 'web_search', 'unknown', 4, 'completed'],
      ['ws_1150_search_3', 'web_search', 'unknown', 5, 'completed'],
      ['msg_1150_partial', 'assistant_text', 'partial_answer', 6, 'completed'],
      ['msg_1150_final', 'assistant_text', 'final_answer', 7, 'completed'],
    ]);
    expect(assistant.items).toHaveLength(8);
    expect(new Set(assistant.items!.map((entry) => entry.itemId)).size).toBe(8);
    expect(assistant.content).toBe(
      [texts.commentary1, texts.commentary2, texts.partial, texts.final].join(''),
    );

    // Collapsed settled turn: one fold plus the terminal answer, nothing merged.
    const collapsed = deriveChatTimelineRowsFromItems({ timeline: [assistant] }).rows;
    expect(collapsed.map((row) => row.kind)).toEqual(['turn-fold', 'message']);
    expect(
      collapsed.filter((row) => row.kind === 'message').map((row) => row.message.text),
    ).toEqual([texts.final]);

    // Expanded turn: provider order, structured tool type and sanitized details.
    const runExpanded = deriveChatTimelineRowsFromItems(
      { timeline: [assistant] },
      { expandedRunIds: new Set([RUN_ID]) },
    ).rows;
    const workGroupIds = new Set(
      runExpanded.flatMap((row) => ('groupId' in row && row.groupId ? [row.groupId] : [])),
    );
    const expanded = deriveChatTimelineRowsFromItems(
      { timeline: [assistant] },
      { expandedRunIds: new Set([RUN_ID]), expandedWorkGroupIds: workGroupIds },
    ).rows;
    expect(expanded.filter((row) => row.kind === 'message').map((row) => row.message.text)).toEqual(
      [texts.commentary1, texts.commentary2, texts.partial, texts.final],
    );
    const workEntries = expanded.flatMap((row) => (row.kind === 'work' ? row.groupedEntries : []));
    expect(workEntries.map((entry) => entry.itemType)).toEqual([
      'reasoning',
      'web_search',
      'web_search',
      'web_search',
    ]);
    expect(workEntries[0]!.detail).toBe(
      assistant.items!.find((entry) => entry.kind === 'reasoning_summary')!.content,
    );
    expect(workEntries.slice(1).map((entry) => entry.structuredPayload?.['query'])).toEqual([
      searches[0]!.query,
      searches[1]!.query,
      searches[2]!.query,
    ]);
    expect(workEntries.slice(1).map((entry) => entry.structuredPayload?.['resultCount'])).toEqual([
      2, 2, 2,
    ]);

    // Reload: the persisted row keeps the same items and the same row stream.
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
        id: 'assistant-p0',
        role: 'assistant',
        content: assistant.content,
        items: [...completedItems].reverse(),
        localAgentSource: { connectionId: 'conn-1', modelId: 'model-1', runId: RUN_ID },
        runTiming: { runId: RUN_ID, startedAt: 1_000, completedAt: 9_420 },
      },
      0,
    );
    expect(replay.items).toHaveLength(8);
    const reloaded = deriveChatTimelineRowsFromItems({ timeline: [replay] }).rows;
    expect(reloaded.map((row) => [row.kind, row.id])).toEqual(
      collapsed.map((row) => [row.kind, row.id]),
    );
    expect(reloaded.filter((row) => row.kind === 'message').map((row) => row.message.text)).toEqual(
      [texts.final],
    );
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
    expect(timeline.value.find((item) => item.role === 'assistant')!.reasoning).toBe(
      'Keep the thought when tool history reaches its bound.',
    );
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
    expect(runtime.answerToolSuspension).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'tool_answer',
        action: 'answer',
        conversationId: CONVERSATION_ID,
        runId: RUN_ID,
        toolCallId: TOOL_CALL_ID,
        answer: 'A',
      }),
      expect.objectContaining({ onEvent: expect.any(Function) }),
      expect.any(AbortSignal),
    );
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
      composerContextEntities: ref([]),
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

describe('explicit native next turn', () => {
  beforeEach(() => localStorage.clear());
  it('transfers held text under the same lock and preserves drafts typed before or after it', async () => {
    let beforeLock: (() => void) | undefined;
    let afterLock: (() => void) | undefined;
    const locks = vi.spyOn(window, 'navigator', 'get').mockReturnValue({
      locks: {
        request: async (_: string, work: () => unknown) => {
          const before = beforeLock;
          beforeLock = undefined;
          before?.();
          const result = await work();
          const update = afterLock;
          afterLock = undefined;
          update?.();
          return result;
        },
      },
    } as unknown as Navigator);
    const fixture = createHarness(() => 'profile-a');
    const choice = {
      runtimeKind: 'local_agent',
      connectionId: 'agent',
      modelId: 'model-1',
    } as const;
    const connections = [
      { id: 'agent', enabled: true, createdAt: 1, revision: 1, writeScopes: [] },
    ];
    const status = {
      status: 'ready',
      modelVisibilityContext: 'mvc1:' + 'a'.repeat(64),
      models: [{ id: 'model-1' }],
    };
    Object.assign(fixture.options, {
      surface: 'desktop',
      localAgent: {
        listConversations: async () => [{ id: CONVERSATION_ID, ...choice }],
        listConnections: async () => connections,
        cachedCatalogConnection: async () => status,
      },
      queueCatalog: () => ({ connections, status, revision: 1 }),
    });
    Object.assign(fixture.conversation.runtimeChoice, { value: choice });
    const queue = fixture.stream.queuedTurn;
    try {
      const turn = queue.begin();
      queue.observe(turn, assistantRunStarted());
      fixture.chatMessage.value = 'held text';
      await queue.enqueue();
      expect(queue.entries.value[0]?.text).toBe('held text');
      // The question can arrive after the edit click, before the queue lock is granted.
      beforeLock = () => {
        fixture.timeline.value = [
          {
            id: 'question',
            role: 'assistant',
            content: '',
            status: 'success',
            askUserRequests: [
              {
                toolCallId: TOOL_CALL_ID,
                question: 'Pick one',
                runId: RUN_ID,
                conversationId: CONVERSATION_ID,
                status: 'pending',
              },
            ],
          },
        ];
      };
      await queue.edit();
      expect(fixture.chatMessage.value).toBe('');
      expect(queue.entries.value[0]?.text).toBe('held text');
      expect(queue.editBlockedReason.value).toBe('Answer the question to edit queued messages');
      pendingRequest(fixture.timeline)!.status = 'sending';
      await queue.edit();
      expect(fixture.chatMessage.value).toBe('');
      pendingRequest(fixture.timeline)!.status = 'answered';
      expect(queue.editBlockedReason.value).toBeNull();
      beforeLock = () => {
        fixture.chatMessage.value = 'typed before transfer';
      };
      await queue.edit();
      expect(fixture.chatMessage.value).toBe('typed before transfer');
      expect(queue.entries.value[0]?.text).toBe('held text');
      fixture.chatMessage.value = '';
      let editorAtUnlock = '';
      afterLock = () => {
        editorAtUnlock = fixture.chatMessage.value;
        fixture.chatMessage.value = 'typed after transfer';
      };
      await queue.edit();
      expect(editorAtUnlock).toBe('held text');
      expect(fixture.chatMessage.value).toBe('typed after transfer');
      expect(queue.item.value).toBeUndefined();

      for (let i = 0; i < 8; i++) {
        fixture.chatMessage.value = 'same text';
        await queue.enqueue();
      }
      const rows = queue.entries.value;
      expect(new Set(rows.map((row) => row.id)).size).toBe(8);
      fixture.chatMessage.value = 'overflow stays in composer';
      await queue.enqueue();
      expect(fixture.chatMessage.value).toBe('overflow stays in composer');
      expect(queue.entries.value).toBe(rows);
      fixture.chatMessage.value = '';
      queue.observe(turn, {
        ...assistantRunStarted(),
        type: 'assistant.run.completed',
        data: { content: 'Done', assistantMessageId: 'reply' },
      } as AssistantRuntimeEvent);
      const release = await queue.release(turn);
      expect(release).toBeDefined();
      queue.hold(turn);
      beforeLock = () => {
        fixture.conversation.chatConversationId.value = 'different';
        fixture.conversation.chatConversationId.value = CONVERSATION_ID;
      };
      expect(await release!.consume(release!.valid)).toBeUndefined();
      expect(queue.entries.value).toBe(rows);
      expect(queue.item.value?.turn).toBeUndefined();
      expect(fixture.chatMessage.value).toBe('');
      expect(fixture.runtime.streamMessage).not.toHaveBeenCalled();
    } finally {
      fixture.wrapper.unmount();
      locks.mockRestore();
    }
  });
  it('restores only held text after remount and does not send without review', async () => {
    let tail = Promise.resolve<unknown>(undefined);
    const locks = vi.spyOn(window, 'navigator', 'get').mockReturnValue({
      locks: {
        request: (_name: string, cb: () => Promise<unknown>) => {
          const next = tail.then(cb);
          tail = next.catch(() => undefined);
          return next;
        },
      },
    } as unknown as Navigator);
    const owner = ref('profile-a');
    const identity = ref('a'.repeat(64));
    const choice = {
      runtimeKind: 'local_agent',
      connectionId: 'agent',
      modelId: 'model-1',
    } as const;
    const connections = [
      { id: 'agent', enabled: true, createdAt: 1, revision: 1, writeScopes: [] },
    ];
    const status = () => ({
      status: 'ready',
      modelVisibilityContext: 'mvc1:' + identity.value,
      models: [{ id: 'model-1' }],
    });
    const configure = () => {
      const result = createHarness(() => owner.value);
      Object.assign(result.options, {
        surface: 'desktop',
        localAgent: {
          listConversations: async () => [{ id: CONVERSATION_ID, ...choice }],
          listConnections: async () => connections,
          cachedCatalogConnection: async () => status(),
        },
        queueCatalog: () => ({ connections, status: status(), revision: 1 }),
      });
      Object.assign(result.conversation.runtimeChoice, { value: choice });
      return result;
    };
    const first = configure();
    const gate = Promise.withResolvers<void>();
    first.runtime.streamMessage.mockImplementation(async (_, handlers) => {
      handlers.onEvent?.(assistantRunStarted());
      await gate.promise;
    });
    const run = first.stream.handleSendChat({} as never, MODEL, 'Chat', () => undefined);
    await vi.waitFor(() => expect(first.runtime.streamMessage).toHaveBeenCalledTimes(1));
    first.chatMessage.value = 'explicit held text';
    await first.stream.queuedTurn.enqueue();
    expect(first.chatMessage.value).toBe('');
    first.chatMessage.value = 'dependent';
    await first.stream.queuedTurn.enqueue();
    const originalRows = first.stream.queuedTurn.entries.value;
    expect(originalRows).toHaveLength(2);
    first.wrapper.unmount();
    gate.resolve();
    await run;
    const second = configure();
    const queue = second.stream.queuedTurn;
    await vi.waitFor(() =>
      expect(queue.item.value).toMatchObject({
        text: 'explicit held text',
        token: expect.any(String),
      }),
    );
    expect(queue.entries.value).toEqual(originalRows);
    expect(queue.item.value?.turn).toBeUndefined();
    identity.value = 'b'.repeat(64);
    const revised = configure();
    await vi.waitFor(() => expect(revised.stream.queuedTurn.entries.value).toEqual(originalRows));
    expect(revised.stream.queuedTurn.item.value?.turn).toBeUndefined();
    expect(revised.runtime.streamMessage).not.toHaveBeenCalled();
    revised.wrapper.unmount();
    Object.assign(second.conversation.runtimeChoice, {
      value: { runtimeKind: 'builtin', providerId: 'provider-1', modelId: 'model-1' },
    });
    expect(queue.entries.value).toHaveLength(0);
    Object.assign(second.conversation.runtimeChoice, { value: choice });
    expect(queue.entries.value).toEqual(originalRows);
    owner.value = 'profile-b';
    expect(queue.item.value).toBeUndefined();
    owner.value = 'profile-a';
    second.conversation.chatConversationId.value = 'other-chat';
    expect(queue.item.value).toBeUndefined();
    second.conversation.chatConversationId.value = CONVERSATION_ID;
    await vi.waitFor(() =>
      expect(queue.item.value).toMatchObject({
        text: 'explicit held text',
        token: expect.any(String),
      }),
    );
    expect(second.runtime.streamMessage).not.toHaveBeenCalled();
    const key = Object.keys(localStorage).find((k) => k.startsWith('ai:held-queued-draft:v2:'))!;
    const original = JSON.parse(localStorage.getItem(key)!);
    localStorage.removeItem(key);
    localStorage.setItem(key, JSON.stringify({ ...original, token: 'replacement' }));
    expect(await queue.remove()).toBe(false);
    expect(queue.item.value).toMatchObject({
      token: 'replacement',
      text: 'explicit held text',
    });
    second.chatMessage.value = '';
    await queue.edit();
    expect(second.chatMessage.value).toBe('explicit held text');
    expect(second.runtime.streamMessage).not.toHaveBeenCalled();
    expect(queue.entries.value).toEqual([originalRows[1]]);
    const stale = configure();
    await vi.waitFor(() =>
      expect(stale.stream.queuedTurn.entries.value).toEqual([originalRows[1]]),
    );
    expect(await queue.remove()).toBe(true);
    stale.chatMessage.value = '';
    await stale.stream.queuedTurn.edit();
    expect(stale.chatMessage.value).toBe('');
    expect(stale.stream.queuedTurn.entries.value).toHaveLength(0);
    expect(stale.runtime.streamMessage).not.toHaveBeenCalled();
    stale.wrapper.unmount();
    second.wrapper.unmount();
    localStorage.setItem(
      key,
      JSON.stringify({ scope: original.scope, text: 'legacy text', token: 'legacy' }),
    );
    const legacy = configure();
    await vi.waitFor(() =>
      expect(legacy.stream.queuedTurn.entries.value).toEqual([
        { id: 'legacy', text: 'legacy text' },
      ]),
    );
    expect(legacy.stream.queuedTurn.item.value?.turn).toBeUndefined();
    expect(legacy.runtime.streamMessage).not.toHaveBeenCalled();
    expect(await legacy.stream.queuedTurn.remove()).toBe(true);
    legacy.wrapper.unmount();
    const third = configure();
    expect(third.stream.queuedTurn.item.value).toBeUndefined();
    expect(third.runtime.streamMessage).not.toHaveBeenCalled();
    const otherKey = key.replace(JSON.stringify(CONVERSATION_ID), JSON.stringify('other-chat'));
    localStorage.setItem(key, JSON.stringify(original));
    localStorage.setItem(otherKey, JSON.stringify(original));
    expect(await third.stream.queuedTurn.deleteChat(CONVERSATION_ID, async () => true)).toBe(true);
    expect(localStorage.getItem(key)).toBe(null);
    expect(localStorage.getItem(otherKey)).not.toBe(null);
    const liveGate = Promise.withResolvers<void>();
    third.runtime.streamMessage.mockImplementationOnce(async (_, handlers) => {
      handlers.onEvent?.(assistantRunStarted());
      await liveGate.promise;
      handlers.onEvent?.({
        ...assistantRunStarted(),
        type: 'assistant.run.completed',
        data: { content: 'Done', assistantMessageId: 'reply' },
      });
    });
    const running = third.stream.handleSendChat({} as never, MODEL, 'Chat', () => undefined);
    await vi.waitFor(() => expect(third.runtime.streamMessage).toHaveBeenCalledTimes(1));
    third.chatMessage.value = 'same text';
    await third.stream.queuedTurn.enqueue();
    const saved = JSON.parse(localStorage.getItem(key)!);
    // Another renderer removed the draft and a new queue reused the same text.
    await navigator.locks.request(key.slice(0, key.lastIndexOf(':') + 1), async () => {
      localStorage.removeItem(key);
      localStorage.setItem(key, JSON.stringify({ ...saved, token: 'different-generation' }));
    });
    liveGate.resolve();
    await running;
    expect(third.runtime.streamMessage).toHaveBeenCalledTimes(1);
    expect(third.stream.queuedTurn.item.value).toMatchObject({
      token: 'different-generation',
      text: 'same text',
    });
    third.wrapper.unmount();
    locks.mockRestore();
  });

  it.each([
    'completed',
    'multiple',
    'second-failed',
    'second-drift',
    'second-model',
    'stop',
    'cancelled',
    'failed',
    'unknown',
    'duplicate',
    'navigate',
    'permission',
    'profile',
    'host-change',
    'remove',
    'approval',
    'new-draft',
    'transport',
  ] as const)('isolates ordered text on %s', async (outcome) => {
    const owner = ref('profile-a');
    const permission = ref<'approval-required' | 'auto'>('approval-required');
    const { stream, options, conversation, runtime, chatMessage } = createHarness(
      () => owner.value,
    );
    const connection = { id: 'agent', enabled: true, createdAt: 1, revision: 1, writeScopes: [] };
    const status = {
      status: 'ready',
      modelVisibilityContext: 'mvc1:' + 'a'.repeat(64),
      models: [{ id: 'model-1' }],
    };
    const choice = {
      runtimeKind: 'local_agent',
      connectionId: 'agent',
      modelId: 'model-1',
    } as const;
    let checks = 0;
    Object.assign(options, {
      surface: 'desktop',
      getPermissionMode: () => permission.value,
      queueCatalog: () => ({ connections: [connection], status, revision: 1 }),
      localAgent: {
        listConnections: async () => {
          checks++;
          return [
            {
              ...connection,
              revision:
                outcome === 'host-change' || (checks === 2 && outcome === 'second-drift') ? 2 : 1,
            },
          ];
        },
        listConversations: async () => [
          {
            ...choice,
            id: CONVERSATION_ID,
            modelId: checks === 2 && outcome === 'second-model' ? 'other' : choice.modelId,
          },
        ],
        cachedCatalogConnection: async () => status,
      },
    });
    Object.assign(runtime, { cancelRun: vi.fn(async () => true) });
    Object.assign(conversation.runtimeChoice, { value: choice });
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const completed = {
      ...assistantRunStarted(),
      type: 'assistant.run.completed',
      data: { content: 'Done', assistantMessageId: 'reply' },
    } as AssistantRuntimeEvent;
    runtime.streamMessage
      .mockImplementationOnce(async (_, handlers) => {
        handlers.onEvent?.(assistantRunStarted());
        await gate;
        if (outcome === 'unknown') return;
        if (outcome === 'approval') handlers.onEvent?.(askUserEvent());
        if (outcome === 'failed' || outcome === 'cancelled') {
          handlers.onEvent?.({
            ...completed,
            type: 'assistant.run.' + outcome,
            data: { message: 'failed', code: 'ERROR' },
          } as AssistantRuntimeEvent);
          return;
        }
        handlers.onEvent?.(completed);
        if (outcome === 'duplicate') handlers.onEvent?.(completed);
        if (outcome === 'transport') throw new Error('unknown acknowledgement');
      })
      .mockImplementationOnce(async (_, handlers) => {
        handlers.onEvent?.({ ...assistantRunStarted(), runId: 'run-2' });
        if (outcome === 'second-failed') {
          handlers.onEvent?.({
            ...completed,
            runId: 'run-2',
            type: 'assistant.run.failed',
            data: { message: 'failed', code: 'ERROR' },
          } as AssistantRuntimeEvent);
          return;
        }
        handlers.onEvent?.({
          ...completed,
          runId: 'run-2',
          data: { content: 'Second', assistantMessageId: 'reply-2' },
        } as AssistantRuntimeEvent);
      });
    const pending = stream.handleSendChat({} as never, MODEL, 'Chat', () => undefined);
    await vi.waitFor(() => expect(runtime.streamMessage).toHaveBeenCalledTimes(1));
    const queue = stream.queuedTurn;
    chatMessage.value = 'first draft';
    queue.enqueue();
    queue.enqueue();
    expect(queue.entries.value[0]?.text).toBe('first draft');
    await queue.edit();
    expect(chatMessage.value).toBe('first draft');
    chatMessage.value = 'edited';
    queue.enqueue();
    if (outcome === 'multiple' || outcome === 'failed' || outcome.startsWith('second-')) {
      chatMessage.value = 'third';
      await queue.enqueue();
      chatMessage.value = 'second initially';
      await queue.enqueue();
      const editing = queue.entries.value[2]!;
      await queue.edit(editing.id);
      expect(chatMessage.value).toBe('second initially');
      chatMessage.value = 'second';
      await queue.enqueue();
      expect(queue.entries.value[2]?.id).toBe(editing.id);
      const [head, third, second] = queue.entries.value;
      expect(new Set(queue.entries.value.map((x) => x.id)).size).toBe(3);
      await queue.move(second!.id, -1);
      expect(queue.entries.value.map((x) => x.text)).toEqual(['edited', 'second', 'third']);
      await queue.removeEntry(third!.id);
      await queue.removeEntry(third!.id);
      expect(queue.entries.value.map((x) => x.id)).toEqual([head!.id, second!.id]);
      runtime.streamMessage.mockImplementationOnce(async (_, handlers) => {
        handlers.onEvent?.({ ...assistantRunStarted(), runId: 'run-3' });
        handlers.onEvent?.({ ...completed, runId: 'run-3' });
      });
    }
    if (outcome === 'remove') await queue.remove();
    if (outcome === 'stop') stream.stopGenerating();
    if (outcome === 'navigate') {
      conversation.chatConversationId.value = 'other';
      expect(queue.item.value).toBeUndefined();
      conversation.chatConversationId.value = CONVERSATION_ID;
    }
    if (outcome === 'profile') owner.value = 'profile-b';
    if (outcome === 'permission') {
      permission.value = 'auto';
      permission.value = 'approval-required';
    }
    if (outcome === 'new-draft') chatMessage.value = 'untouched';
    finish();
    await pending;
    if (outcome.startsWith('second-')) {
      expect(runtime.streamMessage).toHaveBeenCalledTimes(2);
      expect(queue.entries.value.map((x) => x.text)).toEqual(['second']);
      expect(queue.item.value?.turn).toBeUndefined();
      return;
    }
    if (outcome === 'multiple') {
      expect(runtime.streamMessage.mock.calls.slice(1).map(([input]) => input.content)).toEqual([
        'edited',
        'second',
      ]);
      expect(queue.entries.value).toHaveLength(0);
      return;
    }
    if (outcome === 'failed') {
      expect(queue.entries.value.map((x) => x.text)).toEqual(['edited', 'second']);
      expect(queue.item.value?.turn).toBeUndefined();
    }
    if (outcome === 'completed') {
      expect(runtime.streamMessage).toHaveBeenCalledTimes(2);
      expect(runtime.streamMessage.mock.calls[1]?.[0]).toMatchObject({
        conversationId: CONVERSATION_ID,
        content: 'edited',
        attachments: [],
        selectedEntities: [],
      });
    } else expect(runtime.streamMessage).toHaveBeenCalledTimes(1);
    if (['completed', 'remove', 'profile'].includes(outcome))
      expect(queue.item.value).toBeUndefined();
    else {
      expect(queue.entries.value[0]?.text).toBe('edited');
      expect(queue.item.value?.turn).toBeUndefined();
    }
    if (outcome === 'new-draft') expect(chatMessage.value).toBe('untouched');
  });
});
