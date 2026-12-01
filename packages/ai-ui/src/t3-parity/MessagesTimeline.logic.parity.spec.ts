/**
 * Ported from T3 Code `MessagesTimeline.logic.test.ts` at
 * `59c38681cac474c9e627559c501ee8d7d59e6ed5`.
 *
 * Test names and assertions are kept; only the entry builders are local because
 * this slice ships the projection module before MemoFlow's canonical item
 * adapter. Upstream tests that need T3-only capabilities are tracked in
 * `docs/internals/ai-chat-t3-port-map.md` §8 rather than weakened here.
 */
import { describe, expect, it } from 'vitest';
import {
  computeStableMessagesTimelineRows,
  deriveMessagesTimelineRows,
  type MessagesTimelineRow,
} from './messages-timeline.logic';
import type { ChatMessage, TimelineEntry } from './types';

function message(
  id: string,
  second: number,
  role: 'user' | 'assistant',
  options: {
    runId?: string | null;
    inputIntent?: 'turn_start' | 'steer' | 'promoted_queued_to_steer';
    text?: string;
    streaming?: boolean;
    updatedAtSecond?: number;
    attachments?: readonly unknown[];
  } = {},
): TimelineEntry {
  const time = (value: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, value)).toISOString();
  const chat: ChatMessage = {
    id,
    role,
    text: options.text ?? id,
    runId: options.runId === undefined ? 'turn-1' : options.runId,
    ...(options.inputIntent ? { inputIntent: options.inputIntent } : {}),
    ...(options.attachments ? { attachments: options.attachments } : {}),
    createdAt: time(second),
    updatedAt: time(options.updatedAtSecond ?? second),
    streaming: options.streaming ?? false,
  };
  return { kind: 'message', id, createdAt: time(second), message: chat };
}

function work(
  id: string,
  second: number,
  options: {
    runId?: string | null;
    label?: string;
    tone?: string;
    itemType?: string;
    toolLifecycleStatus?: string;
    entryId?: string;
  } = {},
): TimelineEntry {
  const time = (value: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, value)).toISOString();
  return {
    kind: 'work',
    id,
    createdAt: time(second),
    entry: {
      id: options.entryId ?? id,
      createdAt: time(second),
      runId: options.runId === undefined ? 'turn-1' : options.runId,
      label: options.label ?? 'Ran command',
      ...(options.tone ? { tone: options.tone } : { tone: 'tool' }),
      ...(options.itemType ? { itemType: options.itemType } : {}),
      ...(options.toolLifecycleStatus ? { toolLifecycleStatus: options.toolLifecycleStatus } : {}),
    },
  };
}

function assistantRows(rows: MessagesTimelineRow[]) {
  return rows.filter(
    (row): row is Extract<MessagesTimelineRow, { kind: 'message' }> =>
      row.kind === 'message' && row.message.role === 'assistant',
  );
}

function foldRows(rows: MessagesTimelineRow[]) {
  return rows.filter(
    (row): row is Extract<MessagesTimelineRow, { kind: 'turn-fold' }> => row.kind === 'turn-fold',
  );
}

describe('deriveMessagesTimelineRows', () => {
  it('only enables assistant copy for the terminal assistant message in a turn', () => {
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        message('user-1', 0, 'user', { runId: null, text: 'Write a poem' }),
        message('assistant-thought', 10, 'assistant', {
          text: 'I should ground this first.',
          updatedAtSecond: 11,
        }),
        message('assistant-final', 20, 'assistant', {
          text: 'Here is the poem.',
          updatedAtSecond: 30,
        }),
      ],
      expandedRunIds: new Set(['turn-1']),
      isWorking: false,
      activeTurnStartedAt: null,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });

    const assistants = assistantRows(rows);
    expect(assistants).toHaveLength(2);
    expect(assistants[0]?.showAssistantCopyButton).toBe(false);
    expect(assistants[1]?.showAssistantCopyButton).toBe(true);
  });

  it('folds the first assistant message and settled work before the terminal response', () => {
    const timelineEntries: TimelineEntry[] = [
      message('user-1', 0, 'user', { runId: null, text: 'Build it' }),
      message('assistant-first', 5, 'assistant', {
        text: 'Synthetic deployment checklist\n1. Confirm the deployment is ready.',
        updatedAtSecond: 6,
      }),
      work('work-entry-1', 8),
      message('assistant-final', 20, 'assistant', { text: 'Done', updatedAtSecond: 22 }),
    ];

    const collapsedRows = deriveMessagesTimelineRows({
      timelineEntries,
      isWorking: false,
      activeTurnStartedAt: null,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });

    const foldRow = foldRows(collapsedRows)[0];
    expect(foldRow?.runId).toBe('turn-1');
    expect(foldRow?.expanded).toBe(false);
    expect(foldRow?.label).toBe('Worked for 22s');
    expect(collapsedRows.map((row) => row.id)).toEqual([
      'user-1',
      'turn-fold:turn-1',
      'assistant-final',
    ]);

    const expandedRows = deriveMessagesTimelineRows({
      timelineEntries,
      expandedRunIds: new Set(['turn-1']),
      isWorking: false,
      activeTurnStartedAt: null,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });

    expect(expandedRows.map((row) => row.id)).toEqual([
      'user-1',
      'turn-fold:turn-1',
      'assistant-first',
      'work-entry-1',
      'assistant-final',
    ]);
    expect(
      expandedRows.find((row) => row.kind === 'turn-fold' && row.expanded === true),
    ).toBeDefined();
  });

  it.each([1, 2, 3])('folds %i completed activities after the terminal response', (count) => {
    const timelineEntries: TimelineEntry[] = [
      work('work-entry-before-text', 1, {
        label: 'Status updated',
        tone: 'info',
        itemType: undefined,
      }),
      message('assistant-final', 5, 'assistant', {
        text: 'CI is re-running. Waiting.',
        updatedAtSecond: 6,
      }),
      ...Array.from({ length: count }, (_, index) =>
        work(`work-entry-after-text-${index}`, index + 7, {
          entryId: `work-after-text-${index}`,
          itemType: 'command_execution',
          toolLifecycleStatus: 'completed',
        }),
      ),
    ];

    const input = {
      latestRun: {
        runId: 'turn-1',
        status: 'completed' as const,
        startedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, 0)).toISOString(),
        completedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, 10)).toISOString(),
      },
      isWorking: false,
      activeTurnStartedAt: null,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    };
    const rows = deriveMessagesTimelineRows({ ...input, timelineEntries });

    expect(rows.map((row) => row.id)).toEqual(['turn-fold:turn-1', 'assistant-final']);
    const expanded = deriveMessagesTimelineRows({
      ...input,
      timelineEntries,
      expandedRunIds: new Set(['turn-1']),
    });
    expect(
      expanded.some(
        (row) =>
          row.id === 'work-entry-after-text-0' ||
          (row.kind === 'work-toggle' &&
            row.id === 'work-toggle:work-entry-after-text-0' &&
            row.hiddenCount === count),
      ),
    ).toBe(true);

    const failedEntries = timelineEntries.map((entry) =>
      entry.kind === 'work' && entry.id === 'work-entry-after-text-0'
        ? {
            ...entry,
            entry: { ...entry.entry, toolLifecycleStatus: 'failed' as const },
          }
        : entry,
    );
    const failedRows = deriveMessagesTimelineRows({
      ...input,
      timelineEntries: failedEntries,
    });
    expect(failedRows.some((row) => row.id === 'work-entry-after-text-0')).toBe(true);

    const pendingEntries = timelineEntries.map((entry) =>
      entry.kind === 'work' && entry.id === 'work-entry-after-text-0'
        ? {
            ...entry,
            entry: { ...entry.entry, toolLifecycleStatus: 'inProgress' as const },
          }
        : entry,
    );
    const pendingRows = deriveMessagesTimelineRows({
      ...input,
      timelineEntries: pendingEntries,
      latestRun: { ...input.latestRun, status: 'running', completedAt: null },
      isWorking: true,
      activeTurnStartedAt: input.latestRun.startedAt,
    });
    expect(
      pendingRows.some((row) => row.kind === 'work-live' && row.entry.id === 'work-after-text-0'),
    ).toBe(true);
  });

  it('derives a sane duration for a steer-superseded turn with one instant commentary message', () => {
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        message('user-1', 0, 'user', { runId: null, text: 'do it once more' }),
        work('work-entry-before-message', 7, { label: 'Status updated', tone: 'info' }),
        message('assistant-commentary', 9, 'assistant', { text: 'Kicking off call 1.' }),
        work('work-entry-1', 12),
        message('user-2', 14, 'user', { runId: null, text: 'actually do 15' }),
        message('assistant-next', 17, 'assistant', {
          text: 'One down — adjusting.',
          runId: 'turn-2',
          streaming: true,
        }),
      ],
      latestRun: {
        runId: 'turn-2',
        status: 'running',
        startedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, 14)).toISOString(),
        completedAt: null,
      },
      isWorking: true,
      activeTurnStartedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, 14)).toISOString(),
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });

    const foldRow = foldRows(rows)[0];
    expect(foldRow?.runId).toBe('turn-1');
    expect(foldRow?.label).toBe('Worked for 12s');
  });

  it('uses latest-turn timings and the stopped label for an interrupted latest turn', () => {
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [work('work-entry-1', 5)],
      latestRun: {
        runId: 'turn-1',
        status: 'interrupted',
        startedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, 0)).toISOString(),
        completedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, 47)).toISOString(),
      },
      isWorking: false,
      activeTurnStartedAt: null,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });

    expect(rows).toEqual([
      expect.objectContaining({
        kind: 'turn-fold',
        runId: 'turn-1',
        label: 'You stopped after 47s',
        expanded: false,
      }),
    ]);
  });

  it.each(['steer', 'promoted_queued_to_steer'] as const)(
    'keeps the duration header at the initiating prompt when %s arrives before output',
    (inputIntent) => {
      const time = (second: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();
      const entries: TimelineEntry[] = [
        message('initial-prompt', 0, 'user', { inputIntent: 'turn_start' }),
        message('steer', 5, 'user', { inputIntent }),
        work('work', 8),
        message('final', 20, 'assistant', { text: 'Done' }),
      ];
      for (const isWorking of [true, false]) {
        for (const expanded of [true, false]) {
          const rows = deriveMessagesTimelineRows({
            timelineEntries: entries,
            latestRun: {
              runId: 'turn-1',
              status: isWorking ? 'running' : 'completed',
              startedAt: time(0),
              completedAt: isWorking ? null : time(20),
            },
            isWorking,
            activeTurnStartedAt: time(0),
            expandedRunIds: expanded ? new Set(['turn-1']) : new Set(),
            turnDiffSummaries: [],
            supportsConversationRollback: false,
          });
          expect(rows.slice(0, 3).map((row) => row.id)).toEqual([
            'initial-prompt',
            isWorking ? 'working-indicator-row' : 'turn-fold:turn-1',
            'steer',
          ]);
          expect(rows[1]?.createdAt).toBe(time(0));
          if (!isWorking) expect(rows[1]).toMatchObject({ label: 'Worked for 20s', expanded });
          expect(rows.some((row) => row.id === 'final')).toBe(true);
          expect(rows.some((row) => row.id === 'work')).toBe(isWorking || expanded);
        }
      }
    },
  );

  it("splits a settled turn's work at each steer and keeps the total time on top", () => {
    const time = (second: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();
    const entries: TimelineEntry[] = [
      message('prompt', 0, 'user', { inputIntent: 'turn_start' }),
      work('work-before-steer', 4),
      message('steer', 10, 'user', { inputIntent: 'steer' }),
      work('work-after-steer', 15),
      message('final', 30, 'assistant'),
      {
        kind: 'event',
        id: 'late-subagent',
        createdAt: time(50),
        projectedItem: {
          sourceItemId: 'late-subagent',
          item: { type: 'subagent', status: 'completed', runId: 'turn-1' },
        },
      },
    ];
    const rows = (expandedRunIds: ReadonlySet<string>) =>
      deriveMessagesTimelineRows({
        timelineEntries: entries,
        // A later wake run is the latest, so this turn's times come from its entries.
        latestRun: {
          runId: 'wake-run',
          status: 'completed',
          startedAt: time(55),
          completedAt: time(58),
        },
        isWorking: false,
        expandedRunIds,
        turnDiffSummaries: [],
        supportsConversationRollback: false,
      });

    const segmentKey = 'turn-1:steer:steer';
    const collapsed = rows(new Set());
    expect(collapsed.map((row) => row.id)).toEqual([
      'prompt',
      'turn-fold:turn-1',
      'steer',
      `turn-fold:${segmentKey}`,
      'final',
      'late-subagent',
    ]);
    expect(collapsed[1]).toMatchObject({ label: 'Worked for 30s' });
    expect(collapsed[3]).toMatchObject({
      label: 'Continued for 20s',
      createdAt: time(10),
    });

    expect(rows(new Set([segmentKey])).map((row) => row.id)).toEqual([
      'prompt',
      'turn-fold:turn-1',
      'steer',
      `turn-fold:${segmentKey}`,
      'work-after-steer',
      'final',
      'late-subagent',
    ]);
  });

  it('stacks back-to-back steers as one burst with a single steer label', () => {
    const prompt = message('prompt', 0, 'user', { inputIntent: 'turn_start' });
    const workEntry = work('work', 4);
    const firstSteer = message('first-steer', 10, 'user', { inputIntent: 'steer' });
    const deriveRows = (timelineEntries: TimelineEntry[]) =>
      deriveMessagesTimelineRows({
        timelineEntries,
        latestRun: {
          runId: 'turn-1',
          status: 'completed',
          startedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, 0)).toISOString(),
          completedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, 30)).toISOString(),
        },
        isWorking: false,
        expandedRunIds: new Set(),
        turnDiffSummaries: [],
        supportsConversationRollback: false,
      });
    // The second steer arrives while the first message object is reused, as live updates do.
    const before = computeStableMessagesTimelineRows(deriveRows([prompt, workEntry, firstSteer]), {
      result: [],
      byId: new Map(),
    });
    const rows = computeStableMessagesTimelineRows(
      deriveRows([
        prompt,
        workEntry,
        firstSteer,
        message('second-steer', 12, 'user', { inputIntent: 'steer' }),
        message('final', 30, 'assistant'),
      ]),
      before,
    ).result;

    const byId = new Map(rows.map((row) => [row.id, row]));
    expect(byId.get('prompt')).not.toHaveProperty('groupedWithNext');
    expect(byId.get('first-steer')).toMatchObject({
      groupedWithNext: true,
      groupedWithPrevious: false,
      continuesSteer: false,
    });
    expect(byId.get('second-steer')).toMatchObject({
      groupedWithNext: false,
      groupedWithPrevious: true,
      continuesSteer: true,
    });
  });

  it('keeps the previous turn folded while a newly sent message awaits its turn', () => {
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        work('work-entry-1', 5),
        message('assistant-final', 20, 'assistant', { text: 'Done', updatedAtSecond: 22 }),
        message('user-followup', 60, 'user', { runId: null, text: 'yooo' }),
      ],
      latestRun: {
        runId: 'turn-1',
        status: 'completed',
        startedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, 0)).toISOString(),
        completedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, 22)).toISOString(),
      },
      isWorking: true,
      activeTurnStartedAt: new Date(Date.UTC(2026, 0, 1, 0, 1, 0)).toISOString(),
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });

    expect(rows.map((row) => row.id)).toEqual([
      'turn-fold:turn-1',
      'assistant-final',
      'user-followup',
      'working-indicator-row',
      'live-activity-row',
    ]);
    const finalRow = rows.find((row) => row.id === 'assistant-final');
    expect(finalRow?.kind === 'message' && finalRow.showAssistantMeta).toBe(true);
    expect(rows.at(-1)).toMatchObject({ kind: 'thinking' });
  });

  it('does not show Thinking once the provider turn has ended or its reply is streaming', () => {
    const input = {
      timelineEntries: [
        message('user', 0, 'user', { text: 'Take over the queue' }),
      ] as TimelineEntry[],
      latestRun: {
        runId: 'turn-1',
        status: 'running' as const,
        startedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, 0)).toISOString(),
        completedAt: null,
      },
      isWorking: true,
      activeTurnStartedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, 0)).toISOString(),
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    };

    expect(deriveMessagesTimelineRows(input).at(-1)?.kind).toBe('thinking');
    const ended = deriveMessagesTimelineRows({
      ...input,
      latestRun: { ...input.latestRun, turnEnded: true },
    });
    expect(ended.some((row) => row.kind === 'thinking')).toBe(false);

    const streamingReply = deriveMessagesTimelineRows({
      ...input,
      timelineEntries: [
        ...input.timelineEntries,
        message('assistant', 5, 'assistant', {
          text: 'Here is the first paragraph of the answer',
          streaming: true,
          updatedAtSecond: 6,
        }),
      ],
    });
    expect(streamingReply.at(-1)?.id).toBe('assistant');
    expect(streamingReply.some((row) => row.kind === 'thinking')).toBe(false);
  });

  // Upstream `isCompactionCommandMessage` only accepts a bare, attachment-free user `/compact`.
  const deriveWithPrompt = (prompt: TimelineEntry) =>
    deriveMessagesTimelineRows({
      timelineEntries: [prompt],
      latestRun: {
        runId: 'turn-1',
        status: 'completed',
        startedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, 0)).toISOString(),
        completedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, 10)).toISOString(),
      },
      isWorking: false,
      activeTurnStartedAt: null,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });

  it('treats a bare user /compact prompt as the compaction itself', () => {
    const rows = deriveWithPrompt(message('compact-prompt', 0, 'user', { text: '/compact' }));

    expect(rows.some((row) => row.kind === 'context-compaction')).toBe(true);
    expect(rows.some((row) => row.kind === 'message' && row.id === 'compact-prompt')).toBe(false);
  });

  it('keeps a /compact prompt with trailing arguments as a normal message', () => {
    const rows = deriveWithPrompt(message('compact-args', 0, 'user', { text: '/compact explain' }));

    expect(rows.some((row) => row.kind === 'context-compaction')).toBe(false);
    expect(
      rows.some(
        (row) =>
          row.kind === 'message' &&
          row.id === 'compact-args' &&
          row.message.text === '/compact explain',
      ),
    ).toBe(true);
  });

  it('keeps an assistant /compact text as a normal message', () => {
    const rows = deriveWithPrompt(
      message('compact-assistant', 0, 'assistant', { text: '/compact' }),
    );

    expect(rows.some((row) => row.kind === 'context-compaction')).toBe(false);
    expect(
      rows.some(
        (row) =>
          row.kind === 'message' &&
          row.id === 'compact-assistant' &&
          row.message.role === 'assistant',
      ),
    ).toBe(true);
  });

  it('keeps a /compact prompt with attachments as a normal message', () => {
    const rows = deriveWithPrompt(
      message('compact-attachment', 0, 'user', {
        text: '/compact',
        attachments: [{ id: 'attachment-1' }],
      }),
    );

    expect(rows.some((row) => row.kind === 'context-compaction')).toBe(false);
    expect(rows.some((row) => row.kind === 'message' && row.id === 'compact-attachment')).toBe(
      true,
    );
  });
});
