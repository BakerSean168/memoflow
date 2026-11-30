/**
 * Cross-boundary check for the ported projection (#1165 P3 slice A).
 *
 * Feed the ledger's baseline research trace shape
 * (`packages/ai/src/server/local-agent/__fixtures__/codex-native-research-run.ndjson`:
 * commentary → reasoning → 3 webSearch → partial answer → final answer) into the
 * T3-parity projection and record the row/group result.
 */
import { describe, expect, it } from 'vitest';
import { deriveMessagesTimelineRows, type MessagesTimelineRow } from './messages-timeline.logic';
import type { TimelineEntry } from './types';

const RUN = 'turn_1150';
const iso = (ms: number) => new Date(ms).toISOString();

const trace: TimelineEntry[] = [
  {
    kind: 'message',
    id: 'entry_user',
    createdAt: iso(1790400001100),
    message: {
      id: 'msg_1150_user',
      role: 'user',
      text: '帮我查一下本周的科技新闻，重点看 AI 芯片和开源模型，最后用中文表格汇总，并附上公告链接。',
      runId: null,
      createdAt: iso(1790400001100),
      updatedAt: iso(1790400001100),
      streaming: false,
    },
  },
  {
    kind: 'message',
    id: 'entry_commentary_1',
    createdAt: iso(1790400002900),
    message: {
      id: 'msg_1150_commentary_1',
      role: 'assistant',
      text: '我先去检索本周的 AI 芯片与开源模型新闻，确认来源后再整理成表格。',
      runId: RUN,
      createdAt: iso(1790400002400),
      updatedAt: iso(1790400002900),
      streaming: false,
    },
  },
  {
    kind: 'work',
    id: 'entry_reasoning',
    createdAt: iso(1790400003400),
    entry: {
      id: 'rs_1150_plan',
      createdAt: iso(1790400003000),
      runId: RUN,
      itemType: 'reasoning',
      tone: 'thinking',
      label: 'Thought',
      detail: '**规划检索顺序**\n先看芯片路线图，再看开源模型，最后汇总成中文表格。',
      toolLifecycleStatus: 'completed',
    },
  },
  {
    kind: 'work',
    id: 'entry_search_1',
    createdAt: iso(1790400004600),
    entry: {
      id: 'ws_1150_search_1',
      createdAt: iso(1790400003600),
      runId: RUN,
      itemType: 'web_search',
      tone: 'tool',
      label: 'Web search',
      toolTitle: '新一代推理芯片量产，推理成本有望下降',
      toolLifecycleStatus: 'completed',
    },
  },
  {
    kind: 'message',
    id: 'entry_commentary_2',
    createdAt: iso(1790400005200),
    message: {
      id: 'msg_1150_commentary_2',
      role: 'assistant',
      text: '芯片侧信息已经够用，接下来补两块：开源模型发布情况和云厂商的计费变化。',
      runId: RUN,
      createdAt: iso(1790400004800),
      updatedAt: iso(1790400005200),
      streaming: false,
    },
  },
  {
    kind: 'work',
    id: 'entry_search_2',
    createdAt: iso(1790400006400),
    entry: {
      id: 'ws_1150_search_2',
      createdAt: iso(1790400005400),
      runId: RUN,
      itemType: 'web_search',
      tone: 'tool',
      label: 'Web search',
      toolTitle: '开源模型发布说明',
      toolLifecycleStatus: 'completed',
    },
  },
  {
    kind: 'work',
    id: 'entry_search_3',
    createdAt: iso(1790400007600),
    entry: {
      id: 'ws_1150_search_3',
      createdAt: iso(1790400006600),
      runId: RUN,
      itemType: 'web_search',
      tone: 'tool',
      label: 'Web search',
      toolTitle: '云厂商推出按推理计费套餐',
      toolLifecycleStatus: 'completed',
    },
  },
  {
    kind: 'message',
    id: 'entry_partial',
    createdAt: iso(1790400008200),
    message: {
      id: 'msg_1150_partial',
      role: 'assistant',
      text: '阶段性结论：本周主线是推理成本下探。',
      runId: RUN,
      createdAt: iso(1790400007800),
      updatedAt: iso(1790400008200),
      streaming: false,
    },
    projectedItem: {
      sourceItemId: 'msg_1150_partial',
      item: { type: 'assistant_message', status: 'completed', phase: 'partial_answer', runId: RUN },
    },
  },
  {
    kind: 'message',
    id: 'entry_final',
    createdAt: iso(1790400009100),
    message: {
      id: 'msg_1150_final',
      role: 'assistant',
      text: '## 本周科技新闻速览\n\n| 主题 | 关键进展 | 影响 |',
      runId: RUN,
      createdAt: iso(1790400008400),
      updatedAt: iso(1790400009100),
      streaming: false,
    },
    projectedItem: {
      sourceItemId: 'msg_1150_final',
      item: { type: 'assistant_message', status: 'completed', phase: 'final_answer', runId: RUN },
    },
  },
];

const input = {
  timelineEntries: trace,
  latestRun: {
    runId: RUN,
    status: 'completed' as const,
    startedAt: iso(1790400001000),
    completedAt: iso(1790400009420),
  },
  isWorking: false,
  activeTurnStartedAt: null,
  turnDiffSummaries: [],
  supportsConversationRollback: false,
};

function describeRows(rows: MessagesTimelineRow[]) {
  return rows.map((row) =>
    row.kind === 'work-toggle'
      ? { id: row.id, kind: row.kind, hiddenCount: row.hiddenCount }
      : { id: row.id, kind: row.kind },
  );
}

describe('baseline research trace', () => {
  it('projects the 9 projected items into an ordered fold and restores them on expand', () => {
    const collapsed = deriveMessagesTimelineRows(input);
    const expanded = deriveMessagesTimelineRows({
      ...input,
      expandedRunIds: new Set([RUN]),
    });

    // eslint-disable-next-line no-console
    console.log(
      JSON.stringify(
        {
          inputItems: trace.length,
          collapsedRows: describeRows(collapsed),
          expandedRows: describeRows(expanded),
        },
        null,
        2,
      ),
    );

    expect(trace).toHaveLength(9);
    expect(collapsed.map((row) => row.id)).toEqual([
      'entry_user',
      `turn-fold:${RUN}`,
      'entry_final',
    ]);
    expect(collapsed[1]).toMatchObject({ label: 'Worked for 8s', expanded: false });

    expect(expanded.map((row) => row.id)).toEqual([
      'entry_user',
      `turn-fold:${RUN}`,
      'entry_commentary_1',
      'work-toggle:entry_reasoning',
      'entry_commentary_2',
      'work-toggle:entry_search_2',
      'entry_partial',
      'entry_final',
    ]);
    const toggles = expanded.filter((row) => row.kind === 'work-toggle');
    expect(toggles.map((row) => row.id)).toEqual([
      'work-toggle:entry_reasoning',
      'work-toggle:entry_search_2',
    ]);
    expect(toggles.map((row) => row.hiddenCount)).toEqual([2, 2]);
  });
});
