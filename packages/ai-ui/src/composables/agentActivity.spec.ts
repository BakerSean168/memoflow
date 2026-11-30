import { describe, expect, it, vi, afterEach } from 'vitest';
import {
  computeRunElapsedMs,
  deriveChatTimelineRows,
  formatDuration,
  formatWorkingTimer,
  projectAgentActivity,
  reduceRunTimingOnEvent,
  secondTick,
  setItemRunTiming,
  subscribeVisibleSecondTick,
  type ChatRunTiming,
} from './agentActivity';
import type { AssistantRuntimeEvent } from '@memoflow/ai-contracts';
import type { ChatItem } from './types';

const item: ChatItem = {
  id: 'a',
  role: 'assistant',
  content: '',
  status: 'generating',
  nativeActivities: [
    { toolCallId: '1', label: 'commandExecution', state: 'running' },
    {
      toolCallId: '2',
      label: 'execute --token PRIVATE_ARGUMENT',
      state: 'failed',
    },
  ],
};

afterEach(() => {
  vi.useRealTimers();
});

describe('Agent activity projection', () => {
  it('projects concurrent native tools and real failure without arguments or inferred reasoning', () => {
    const view = projectAgentActivity(item);
    expect(view.phase).toBe('processing');
    expect(view.active).toBe(true);
    expect(view.running.map((call) => call.name)).toEqual(['commandExecution']);
    expect(view.records[1]).toMatchObject({ name: '', state: 'failed' });
    expect(JSON.stringify(view)).not.toContain('PRIVATE_ARGUMENT');
    expect(projectAgentActivity({ ...item, nativeActivities: [] }).phase).toBe('preparing');
    expect(
      projectAgentActivity({
        ...item,
        nativeActivities: [],
        activityUpdatedAt: 1,
      }).phase,
    ).toBe('processing');
  });

  it.each(['success', 'aborted', 'error', 'interrupted'] as const)(
    'never replays a running snapshot as live after %s',
    (status) => {
      const view = projectAgentActivity({ ...item, status });
      expect(view.active).toBe(false);
      expect(view.running).toEqual([]);
      expect(view.records[0].state).toBe('interrupted');
      expect(view.records[1].state).toBe('failed');
    },
  );

  it('pauses for pending or sending input including restored suspended runs', () => {
    for (const status of ['pending', 'sending'] as const) {
      const view = projectAgentActivity({
        ...item,
        status: 'success',
        askUserRequests: [
          {
            toolCallId: 'ask',
            runId: 'r',
            conversationId: 'c',
            question: 'Choose',
            status,
          },
        ],
      });
      expect(view.phase).toBe('waiting');
      expect(view.active).toBe(false);
    }
  });

  it('bounds the history and keeps stable tool identifiers', () => {
    const view = projectAgentActivity({
      ...item,
      nativeActivities: Array.from({ length: 300 }, (_, i) => ({
        toolCallId: `${i}`,
        label: 'search',
        state: 'completed',
      })),
    });
    expect(view.records).toHaveLength(256);
    expect(view.records.at(-1)?.id).toBe('native:299');
  });
});

describe('Run timing reducer and duration formatting', () => {
  function runtimeEvent(
    type: AssistantRuntimeEvent['type'],
    createdAt: number,
    sequence = 1,
    runId = 'run-1',
    data: Record<string, unknown> = {},
  ): AssistantRuntimeEvent {
    return {
      eventId: `${runId}:${sequence}`,
      runId,
      conversationId: 'conv-1',
      sequence,
      createdAt,
      type,
      data,
    } as AssistantRuntimeEvent;
  }

  it('computes elapsed time from runtime started to terminal events excluding approval pauses', () => {
    let timing = reduceRunTimingOnEvent(
      undefined,
      runtimeEvent('assistant.run.started', 1_000, 1),
      false,
      1_000,
    );
    // Duplicate started event must not reset startedAt.
    timing = reduceRunTimingOnEvent(
      timing,
      runtimeEvent('assistant.run.started', 2_500, 2),
      false,
      2_500,
    );
    expect(timing.startedAt).toBe(1_000);

    // Waiting for approval pauses generation clock at 3_000ms.
    timing = reduceRunTimingOnEvent(
      timing,
      runtimeEvent('assistant.approval.required', 3_000, 3),
      true,
      3_000,
    );
    expect(computeRunElapsedMs(timing, 8_000)).toBe(2_000);

    // Approval resolved at 7_000ms -> 4_000ms excluded.
    timing = reduceRunTimingOnEvent(
      timing,
      runtimeEvent('assistant.approval.resolved', 7_000, 4),
      false,
      7_000,
    );
    // Run completes at 10_500ms -> active elapsed = 10_500 - 1_000 - 4_000 = 5_500ms.
    timing = reduceRunTimingOnEvent(
      timing,
      runtimeEvent('assistant.run.completed', 10_500, 5, 'run-1', { content: 'ok' }),
      false,
      10_500,
    );
    expect(computeRunElapsedMs(timing)).toBe(5_500);

    // Late non-terminal events after terminal cannot reopen or mutate timing.
    const afterLate = reduceRunTimingOnEvent(
      timing,
      runtimeEvent('assistant.run.started', 99_000, 6),
      false,
      99_000,
    );
    expect(computeRunElapsedMs(afterLate)).toBe(5_500);
  });

  it('never fabricates elapsed time when started or terminal events are missing', () => {
    const startedOnly = reduceRunTimingOnEvent(
      undefined,
      runtimeEvent('assistant.run.started', 1_000, 1),
      false,
      1_000,
    );
    expect(computeRunElapsedMs(startedOnly)).toBeNull();

    const terminalWithoutStarted = reduceRunTimingOnEvent(
      undefined,
      runtimeEvent('assistant.run.completed', 5_000, 2, 'run-2', { content: 'ok' }),
      false,
      5_000,
    );
    expect(computeRunElapsedMs(terminalWithoutStarted)).toBeNull();
    expect(computeRunElapsedMs(null)).toBeNull();
  });

  it('handles out-of-order started arriving after pause/terminal events', () => {
    let timing = reduceRunTimingOnEvent(
      undefined,
      runtimeEvent('assistant.approval.required', 4_000, 2),
      true,
      4_000,
    );
    timing = reduceRunTimingOnEvent(
      timing,
      runtimeEvent('assistant.run.started', 1_500, 1),
      true,
      1_500,
    );
    timing = reduceRunTimingOnEvent(
      timing,
      runtimeEvent('assistant.run.cancelled', 6_500, 3),
      false,
      6_500,
    );
    expect(computeRunElapsedMs(timing)).toBe(2_500);
  });

  it('formats durations across ms, seconds, minutes, and hours in en-US and zh-CN', () => {
    expect(formatDuration(450, 'en-US')).toBe('450ms');
    expect(formatDuration(4_240, 'en-US')).toBe('4.2s');
    expect(formatDuration(65_000, 'en-US')).toBe('1m 5s');
    expect(formatDuration(3_661_000, 'en-US')).toBe('1h 1m 1s');
    expect(formatWorkingTimer(9_900, 'en-US')).toBe('9s');

    expect(formatDuration(4_240, 'zh-CN')).toBe('4.2 秒');
    expect(formatDuration(65_000, 'zh-CN')).toBe('1 分 5 秒');
    expect(formatWorkingTimer(9_900, 'zh-CN')).toBe('9 秒');
  });

  it('shares a single secondTick timer across subscribers and clears when all unsubscribe', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const a = vi.fn();
    const b = vi.fn();
    const unsubA = subscribeVisibleSecondTick(a);
    const unsubB = secondTick.subscribe(b);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(a).toHaveBeenCalled();
    expect(b).toHaveBeenCalledTimes(1);
    unsubA();
    expect(vi.getTimerCount()).toBe(1);
    unsubB();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('Pure timeline / turn projection (T3 alignment)', () => {
  it.each([false, true])(
    'preserves chronological order and latest activity in long active tool groups, expanded=%s',
    (expanded) => {
      const assistant: ChatItem = {
        id: 'assistant-long',
        role: 'assistant',
        content: '',
        status: 'generating',
        localAgentSource: { connectionId: 'conn-1', modelId: 'gpt-5', runId: 'long-active-run' },
        nativeActivities: Array.from({ length: 300 }, (_, index) => ({
          toolCallId: `tool-${index}`,
          label: `tool_${index}`,
          state: index === 299 ? 'running' : 'completed',
        })),
      };
      const groupId = 'work-group:run:long-active-run';
      const rows = deriveChatTimelineRows({
        timeline: [assistant],
        expandedWorkGroupIds: new Set(expanded ? [groupId] : []),
      });
      expect(rows.map((row) => row.kind)).toEqual(
        expanded ? ['working', 'work-live', 'work'] : ['working', 'work-live'],
      );
      const live = rows.find((row) => row.kind === 'work-live');
      expect(live).toMatchObject({
        kind: 'work-live',
        active: true,
        groupId,
        entry: { id: 'native:tool-299', name: 'tool_299', state: 'running' },
      });
      const turn = live!.turn;
      expect(turn.records).toHaveLength(256);
      expect(turn.records[0]?.id).toBe('native:tool-44');
      expect(turn.records.at(-1)?.id).toBe('native:tool-299');

      const details = rows.filter((row) => row.kind === 'work');
      expect(details).toHaveLength(expanded ? 1 : 0);
      if (expanded && live?.kind === 'work-live') {
        expect(details[0]).toMatchObject({
          isExpandedToolGroup: true,
          groupedEntries: live.groupedEntries,
        });
      }
    },
  );

  it('aggregates receipt and reply items of the same run without swallowing approvals or requests', () => {
    const approvalReceiptItem: ChatItem = {
      id: 'receipt-1',
      role: 'assistant',
      content: '',
      status: 'success',
      approvals: [
        {
          runId: 'run-42',
          conversationId: 'conv-1',
          toolCallId: 'call-write',
          toolName: 'routine_create',
          category: 'edit',
          risk: 'high',
          status: 'approved',
        },
      ],
      toolActivities: [
        { toolCallId: 'call-read', toolName: 'knowledge_search', state: 'completed' },
      ],
    };
    const replyItem: ChatItem = {
      id: 'reply-1',
      role: 'assistant',
      content: 'Routine created.',
      status: 'success',
      toolActivities: [
        { toolCallId: 'call-write', toolName: 'routine_create', state: 'completed' },
      ],
    };
    const timingByItem = new Map<ChatItem, ChatRunTiming>([
      [
        replyItem,
        {
          runId: 'run-42',
          startedAt: 1_000,
          completedAt: 5_200,
          pausedDurationMs: 0,
          terminalObserved: true,
        },
      ],
    ]);

    const rows = deriveChatTimelineRows({
      timeline: [
        { id: 'u1', role: 'user', content: 'Create it', status: 'success' },
        approvalReceiptItem,
        replyItem,
      ],
      getRunTiming: (entry) => timingByItem.get(entry) ?? null,
    });

    // User bubble, the turn's "Worked for" fold, the approval's own row, then the
    // reply's message row. The fold never swallows approval cards.
    expect(rows.map((row) => row.kind)).toEqual([
      'user-message',
      'turn-fold',
      'approval',
      'assistant-message',
    ]);
    const fold = rows[1]!;
    expect(fold.kind === 'turn-fold' ? fold.elapsedMs : null).toBe(4_200);
    expect(fold.kind === 'turn-fold' ? fold.expanded : null).toBe(false);
    expect(fold.kind === 'turn-fold' ? [...fold.hiddenMessageIds] : null).toEqual([]);
    const approvalRow = rows[2]!;
    expect(approvalRow.kind === 'approval' ? approvalRow.approval.toolCallId : null).toBe(
      'call-write',
    );
    const messageRow = rows[3];
    const turn = messageRow!.kind === 'assistant-message' ? messageRow!.turn : null;
    expect(turn).not.toBeNull();
    expect(turn!.approvals).toHaveLength(1);
    expect(turn!.records.map((r) => r.id)).toEqual(['tool:call-read', 'tool:call-write']);
    expect(turn!.foldRow).not.toBeNull();
    expect(turn!.workRows).toEqual([]);
    expect(turn!.elapsedMs).toBe(4_200);
    expect(turn!.messages.map((m) => m.item.content)).toEqual(['Routine created.']);

    const expandedRows = deriveChatTimelineRows({
      timeline: [
        { id: 'u1', role: 'user', content: 'Create it', status: 'success' },
        approvalReceiptItem,
        replyItem,
      ],
      expandedTurnKeys: new Set([turn!.turnKey]),
      getRunTiming: (entry) => timingByItem.get(entry) ?? null,
    });
    expect(expandedRows.map((row) => row.kind)).toEqual([
      'user-message',
      'turn-fold',
      'work',
      'approval',
      'work',
      'assistant-message',
    ]);
    const expandedTurn = expandedRows[1]!.turn;
    expect(expandedTurn.foldRow?.expanded).toBe(true);
  });

  it('keeps failed turns and failed tool groups unfolded by default and allows collapsing them', () => {
    const failedItem: ChatItem = {
      id: 'failed-1',
      role: 'assistant',
      content: '',
      status: 'error',
      toolActivities: [
        { toolCallId: 'c1', toolName: 'knowledge_search', state: 'completed' },
        { toolCallId: 'c2', toolName: 'routine_create', state: 'failed' },
      ],
    };
    const rows = deriveChatTimelineRows({ timeline: [failedItem] });
    expect(rows.map((row) => row.kind)).toEqual([
      'turn-fold',
      'work-toggle',
      'work',
      'assistant-message',
    ]);
    const fold = rows[0]!;
    expect(fold.kind === 'turn-fold' ? fold.expanded : null).toBe(true);

    const collapsed = deriveChatTimelineRows({
      timeline: [failedItem],
      collapsedTurnKeys: new Set([rows[0]!.kind === 'turn-fold' ? rows[0]!.turnKey : '']),
    });
    expect(collapsed.map((row) => row.kind)).toEqual(['turn-fold', 'assistant-message']);
    const collapsedFold = collapsed[0]!;
    expect(collapsedFold.kind === 'turn-fold' ? collapsedFold.expanded : null).toBe(false);
  });

  it('folds a successful turn’s commentary and tool work behind Worked for, keeping the reply', () => {
    const commentary: ChatItem = {
      id: 'commentary-1',
      role: 'assistant',
      content: 'Let me check the schedule first.',
      status: 'success',
      localAgentSource: { connectionId: 'c', modelId: 'm', runId: 'run-fold' },
      toolActivities: [{ toolCallId: 'call-a', toolName: 'schedule_overview', state: 'completed' }],
    };
    const reply: ChatItem = {
      id: 'reply-1',
      role: 'assistant',
      content: 'Your morning is free.',
      status: 'success',
      localAgentSource: { connectionId: 'c', modelId: 'm', runId: 'run-fold' },
      toolActivities: [{ toolCallId: 'call-b', toolName: 'schedule_read', state: 'completed' }],
    };
    const timeline: ChatItem[] = [
      { id: 'u1', role: 'user', content: 'What is on today?', status: 'success' },
      commentary,
      reply,
    ];

    const collapsed = deriveChatTimelineRows({ timeline });
    expect(collapsed.map((row) => row.kind)).toEqual([
      'user-message',
      'turn-fold',
      'assistant-message',
    ]);
    const fold = collapsed[1]!;
    expect(fold.kind === 'turn-fold' ? fold.status : null).toBe('completed');
    expect(fold.kind === 'turn-fold' ? [...fold.hiddenMessageIds] : null).toEqual(['commentary-1']);
    const visible = collapsed[2]!;
    expect(visible.kind === 'assistant-message' ? visible.item.id : null).toBe('reply-1');

    const expanded = deriveChatTimelineRows({
      timeline,
      expandedTurnKeys: new Set([fold.turnKey]),
    });
    // B1's original row order comes back untouched: work and text per item.
    expect(expanded.map((row) => row.kind)).toEqual([
      'user-message',
      'turn-fold',
      'work',
      'assistant-message',
      'work',
      'assistant-message',
    ]);
    expect(
      expanded.filter((row) => row.kind === 'assistant-message').map((row) => row.item.id),
    ).toEqual(['commentary-1', 'reply-1']);
  });

  it('does not fold a completed turn whose only content is the final reply', () => {
    const rows = deriveChatTimelineRows({
      timeline: [
        { id: 'u1', role: 'user', content: 'Hi', status: 'success' },
        { id: 'reply-1', role: 'assistant', content: 'Hello.', status: 'success' },
      ],
    });
    expect(rows.map((row) => row.kind)).toEqual(['user-message', 'assistant-message']);
    expect(rows[1]!.turn.foldRow).toBeNull();
  });

  it('keeps an explicitly stopped turn unfolded behind a status badge', () => {
    const stopped: ChatItem = {
      id: 'stopped-1',
      role: 'assistant',
      content: 'Partial answer',
      status: 'aborted',
      toolActivities: [{ toolCallId: 'c1', toolName: 'knowledge_search', state: 'completed' }],
    };
    const rows = deriveChatTimelineRows({ timeline: [stopped] });
    expect(rows.map((row) => row.kind)).toEqual(['turn-status', 'work', 'assistant-message']);
    const badge = rows[0]!;
    expect(badge.kind === 'turn-status' ? badge.status : null).toBe('cancelled');
    expect(badge.turn.foldRow).toBeNull();
    // The interrupted item keeps its partial text visible rather than folding it away.
    expect(rows[2]!.kind === 'assistant-message' ? rows[2]!.item.content : null).toBe(
      'Partial answer',
    );

    const collapsed = deriveChatTimelineRows({
      timeline: [stopped],
      collapsedTurnKeys: new Set([badge.turnKey]),
    });
    expect(collapsed.map((row) => row.kind)).toEqual(['turn-status', 'work', 'assistant-message']);
  });

  it('never folds business interruption copy', () => {
    const interruption: ChatItem = {
      id: 'goal-runtime:1',
      role: 'assistant',
      content: 'The goal workflow stopped. Your draft is preserved.',
      status: 'interrupted',
      toolActivities: [{ toolCallId: 'c1', toolName: 'goal_create', state: 'interrupted' }],
      workflowInterruption: { draftPreserved: true, confirmation: 'stopped' },
    };
    const rows = deriveChatTimelineRows({ timeline: [interruption] });
    expect(rows.map((row) => row.kind)).toEqual(['turn-status', 'work', 'assistant-message']);
    const text = rows.find((row) => row.kind === 'assistant-message');
    expect(text?.kind === 'assistant-message' ? text.item.content : null).toContain(
      'draft is preserved',
    );
    expect(rows[0]!.turn.foldRow).toBeNull();
  });

  it('groups consecutive user messages and omits empty internal assistant bubbles', () => {
    const rows = deriveChatTimelineRows({
      timeline: [
        { id: 'u1', role: 'user', content: 'First', status: 'success' },
        { id: 'u2', role: 'user', content: 'Second', status: 'success' },
        { id: 'empty', role: 'assistant', content: '', status: 'success' },
      ],
    });
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      kind: 'user-message',
      groupedWithPrevious: false,
      groupedWithNext: true,
    });
    expect(rows[1]).toMatchObject({
      kind: 'user-message',
      groupedWithPrevious: true,
      groupedWithNext: false,
    });
  });

  it('interleaves assistant text and tool rows in occurrence order with stable row ids', () => {
    const first: ChatItem = {
      id: 'reply-a',
      role: 'assistant',
      content: 'First finding.',
      status: 'success',
      localAgentSource: { connectionId: 'c', modelId: 'm', runId: 'run-interleaved' },
      toolActivities: [{ toolCallId: 'call-a', toolName: 'knowledge_search', state: 'completed' }],
    };
    const second: ChatItem = {
      id: 'reply-b',
      role: 'assistant',
      content: 'Second finding.',
      status: 'success',
      localAgentSource: { connectionId: 'c', modelId: 'm', runId: 'run-interleaved' },
      toolActivities: [{ toolCallId: 'call-b', toolName: 'routine_create', state: 'failed' }],
    };
    const rows = deriveChatTimelineRows({
      timeline: [
        { id: 'u1', role: 'user', content: 'Investigate', status: 'success' },
        first,
        second,
      ],
    });

    expect(rows.map((row) => row.kind)).toEqual([
      'user-message',
      'turn-fold',
      'work',
      'assistant-message',
      'work',
      'assistant-message',
    ]);
    expect(
      rows.filter((row) => row.kind === 'assistant-message').map((row) => row.item.id),
    ).toEqual(['reply-a', 'reply-b']);
    expect(new Set(rows.map((row) => row.id)).size).toBe(rows.length);
  });

  it('projects native items by ordinal: independent reasoning, structured searches, one terminal reply', () => {
    // Same run order as the P0 codex-native-research-run fixture.
    const nativeRun: ChatItem = {
      id: 'native-run',
      role: 'assistant',
      content: 'I will search.Still searching.Final answer.',
      status: 'success',
      localAgentSource: { connectionId: 'c', modelId: 'm', runId: 'native-run' },
      nativeActivities: [{ toolCallId: 'search-1', label: 'webSearch', state: 'completed' }],
      items: [
        {
          itemId: 'native-run:commentary-1',
          runId: 'native-run',
          providerItemId: 'commentary-1',
          ordinal: 0,
          kind: 'assistant_text',
          phase: 'commentary',
          status: 'completed',
          content: 'I will search.',
        },
        {
          itemId: 'native-run:reasoning-1',
          runId: 'native-run',
          providerItemId: 'reasoning-1',
          ordinal: 1,
          kind: 'reasoning_summary',
          phase: 'unknown',
          status: 'completed',
          content: 'Plan the search order first.',
        },
        {
          itemId: 'native-run:search-1',
          runId: 'native-run',
          providerItemId: 'search-1',
          ordinal: 2,
          kind: 'web_search',
          phase: 'unknown',
          status: 'completed',
          content: '',
          detail: { kind: 'search', query: 'AI chip ramp', resultCount: 2 },
        },
        {
          itemId: 'native-run:commentary-2',
          runId: 'native-run',
          providerItemId: 'commentary-2',
          ordinal: 3,
          kind: 'assistant_text',
          phase: 'commentary',
          status: 'completed',
          content: 'Still searching.',
        },
        {
          itemId: 'native-run:search-2',
          runId: 'native-run',
          providerItemId: 'search-2',
          ordinal: 4,
          kind: 'web_search',
          phase: 'unknown',
          status: 'completed',
          content: '',
          detail: { kind: 'search', query: 'open model release', resultCount: 2 },
        },
        {
          itemId: 'native-run:search-3',
          runId: 'native-run',
          providerItemId: 'search-3',
          ordinal: 5,
          kind: 'web_search',
          phase: 'unknown',
          status: 'completed',
          content: '',
          detail: { kind: 'search', query: 'inference billing', resultCount: 2 },
        },
        {
          itemId: 'native-run:partial-1',
          runId: 'native-run',
          providerItemId: 'partial-1',
          ordinal: 6,
          kind: 'assistant_text',
          phase: 'partial_answer',
          status: 'completed',
          content: 'Partial answer.',
        },
        {
          itemId: 'native-run:final-1',
          runId: 'native-run',
          providerItemId: 'final-1',
          ordinal: 7,
          kind: 'assistant_text',
          phase: 'final_answer',
          status: 'completed',
          content: 'Final answer.',
        },
      ],
    };
    setItemRunTiming(nativeRun, {
      runId: 'native-run',
      startedAt: 1_000,
      completedAt: 9_420,
      pausedDurationMs: 0,
      terminalObserved: true,
    });
    const timeline: ChatItem[] = [
      { id: 'u1', role: 'user', content: 'Research this week', status: 'success' },
      nativeRun,
    ];

    const collapsed = deriveChatTimelineRows({ timeline });
    expect(collapsed.map((row) => row.kind)).toEqual([
      'user-message',
      'turn-fold',
      'assistant-message',
    ]);
    const fold = collapsed[1]!;
    expect(fold.kind === 'turn-fold' ? fold.elapsedMs : null).toBe(8_420);
    const visible = collapsed[2]!;
    // Commentary and the partial answer fold away; only the terminal reply shows.
    expect(visible.kind === 'assistant-message' ? visible.item.content : null).toBe(
      'Final answer.',
    );

    const expanded = deriveChatTimelineRows({
      timeline,
      expandedTurnKeys: new Set([fold.turnKey]),
    });
    expect(expanded.map((row) => row.kind)).toEqual([
      'user-message',
      'turn-fold',
      'assistant-message',
      'work',
      'work',
      'assistant-message',
      'work',
      'work',
      'assistant-message',
      'assistant-message',
    ]);
    expect(
      expanded
        .filter((row) => row.kind === 'assistant-message')
        .map((row) => (row.kind === 'assistant-message' ? row.item.content : '')),
    ).toEqual(['I will search.', 'Still searching.', 'Partial answer.', 'Final answer.']);
    const workRecords = expanded.flatMap((row) => (row.kind === 'work' ? row.groupedEntries : []));
    // One record per item, in ordinal order; the legacy nativeActivities snapshot
    // of search-1 must not duplicate its item.
    expect(workRecords.map((record) => [record.itemKind, record.ordinal])).toEqual([
      ['reasoning_summary', 1],
      ['web_search', 2],
      ['web_search', 4],
      ['web_search', 5],
    ]);
    expect(workRecords[0]).toMatchObject({
      reasoning: 'Plan the search order first.',
      state: 'completed',
    });
    expect(workRecords[1]?.detail).toEqual({
      kind: 'search',
      query: 'AI chip ramp',
      resultCount: 2,
    });
    expect(new Set(expanded.map((row) => row.id)).size).toBe(expanded.length);
  });

  it('reconstructs the same native timeline after a persisted reload in any item order', () => {
    const source: ChatItem = {
      id: 'reload-run',
      role: 'assistant',
      content: 'Before.Final.',
      status: 'success',
      localAgentSource: { connectionId: 'c', modelId: 'm', runId: 'reload-run' },
      items: [
        {
          itemId: 'reload-run:text-1',
          runId: 'reload-run',
          providerItemId: 'text-1',
          ordinal: 0,
          kind: 'assistant_text',
          phase: 'commentary',
          status: 'completed',
          content: 'Before.',
        },
        {
          itemId: 'reload-run:search-1',
          runId: 'reload-run',
          providerItemId: 'search-1',
          ordinal: 1,
          kind: 'web_search',
          phase: 'unknown',
          status: 'completed',
          content: '',
          detail: { kind: 'search', query: 'q', resultCount: 1 },
        },
        {
          itemId: 'reload-run:text-2',
          runId: 'reload-run',
          providerItemId: 'text-2',
          ordinal: 2,
          kind: 'assistant_text',
          phase: 'final_answer',
          status: 'completed',
          content: 'Final.',
        },
      ],
    };
    const timing: ChatRunTiming = {
      runId: 'reload-run',
      startedAt: 1_000,
      completedAt: 3_000,
      pausedDurationMs: 0,
      terminalObserved: true,
    };
    setItemRunTiming(source, timing);
    const live = deriveChatTimelineRows({ timeline: [source] });

    // A persisted row round-trips as JSON and may list items in physical order.
    const persisted = JSON.parse(
      JSON.stringify({ ...source, items: [...source.items!].reverse() }),
    ) as ChatItem;
    setItemRunTiming(persisted, timing);
    const reloaded = deriveChatTimelineRows({ timeline: [persisted] });
    expect(reloaded.map((row) => [row.kind, row.id])).toEqual(
      live.map((row) => [row.kind, row.id]),
    );
    expect(
      reloaded
        .filter((row) => row.kind === 'assistant-message')
        .map((row) => (row.kind === 'assistant-message' ? row.item.content : '')),
    ).toEqual(['Final.']);
    const reloadedExpanded = deriveChatTimelineRows({
      timeline: [persisted],
      expandedTurnKeys: new Set(['run:reload-run']),
    });
    expect(
      reloadedExpanded
        .filter((row) => row.kind === 'work')
        .map((row) => (row.kind === 'work' ? row.groupedEntries[0]?.ordinal : null)),
    ).toEqual([1]);
  });
});
