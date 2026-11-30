import type { Meta, StoryObj } from '@storybook/vue3-vite';
import { expect, userEvent, within } from 'storybook/test';
import type { AssistantRuntimeItemView } from '@memoflow/ai-contracts';
import type { ChatItem } from '../composables/types';
import { setItemRunTiming } from '../composables/agentActivity';
import AIActivityTimeline from './AIActivityTimeline.vue';

const base: ChatItem = {
  id: 'assistant-1',
  role: 'assistant',
  content: '',
  status: 'generating',
  activityUpdatedAt: Date.now(),
};

const meta = {
  title: 'Business/AI/AIActivityTimeline',
  component: AIActivityTimeline,
  tags: ['autodocs'],
  parameters: { layout: 'padded' },
  decorators: [() => ({ template: '<div style="max-width: 640px;"><story /></div>' })],
  args: { item: base },
} satisfies Meta<typeof AIActivityTimeline>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Processing: Story = {};

export const RunningTools: Story = {
  args: {
    item: {
      ...base,
      nativeActivities: [
        { toolCallId: 'tool-1', label: 'commandExecution', state: 'running' },
        { toolCallId: 'tool-2', label: 'search', state: 'running' },
      ],
    },
  },
};

export const FailedTool: Story = {
  args: {
    item: {
      ...base,
      nativeActivities: [
        { toolCallId: 'tool-1', label: 'commandExecution', state: 'completed' },
        { toolCallId: 'tool-2', label: 'search', state: 'failed' },
      ],
    },
  },
};

export const WaitingForInput: Story = {
  args: {
    item: {
      ...base,
      askUserRequests: [
        {
          toolCallId: 'question-1',
          question: 'Which workspace should I update?',
          conversationId: 'conversation-1',
          runId: 'run-1',
          status: 'pending',
        },
      ],
    },
  },
};

export const Completed: Story = {
  args: {
    item: {
      ...base,
      status: 'success',
      content: 'The plan was updated.',
      nativeActivities: [{ toolCallId: 'tool-1', label: 'commandExecution', state: 'completed' }],
    },
  },
};

export const Interrupted: Story = {
  args: {
    item: { ...base, status: 'interrupted', content: 'Run stopped by the user.' },
  },
};

/** B3a's real native-controller round: fold → Thought + search → reasoning / 0 results. */
export const ThinkingAndDetails: Story = {
  args: {
    item: {
      ...base,
      id: 'b3a-replay',
      status: 'success',
      content: 'No notes found.',
      createdAt: Date.now(),
      reasoning: 'Check the notes first.',
      toolActivities: [
        {
          toolCallId: 'native-search',
          toolName: 'knowledge_search',
          state: 'completed',
          detail: { kind: 'result', resultCount: 0 },
        },
      ],
    },
  },
};

export const FailedThinkingAndCommand: Story = {
  args: {
    item: {
      ...base,
      status: 'error',
      reasoning: 'Check **permissions** before creating the goal.',
      toolActivities: [
        {
          toolCallId: 'goal',
          toolName: 'routine_create',
          state: 'failed',
          detail: { kind: 'command', command: 'routine_create', truncated: true },
        },
      ],
    },
  },
};

/**
 * The P0 research run settled: the fold title carries its own duration and stays
 * one continuous click target, and expanding restores the provider item order.
 */
const p0RunId = 'p0-research-run';
const p0Items: AssistantRuntimeItemView[] = [
  {
    itemId: `${p0RunId}:msg_1150_commentary_1`,
    runId: p0RunId,
    providerItemId: 'msg_1150_commentary_1',
    ordinal: 0,
    kind: 'assistant_text',
    phase: 'commentary',
    status: 'completed',
    content: '我先去检索本周的 AI 芯片与开源模型新闻，确认来源后再整理成表格。',
  },
  {
    itemId: `${p0RunId}:rs_1150_plan`,
    runId: p0RunId,
    providerItemId: 'rs_1150_plan',
    ordinal: 1,
    kind: 'reasoning_summary',
    phase: 'unknown',
    status: 'completed',
    content: '**规划检索顺序**\n先看芯片路线图，再看开源模型，最后汇总成中文表格。',
  },
  {
    itemId: `${p0RunId}:ws_1150_search_1`,
    runId: p0RunId,
    providerItemId: 'ws_1150_search_1',
    ordinal: 2,
    kind: 'web_search',
    phase: 'unknown',
    status: 'completed',
    content: '',
    detail: { kind: 'search', query: '2026年11月 AI 芯片 推理 量产 新闻', resultCount: 2 },
  },
  {
    itemId: `${p0RunId}:msg_1150_final`,
    runId: p0RunId,
    providerItemId: 'msg_1150_final',
    ordinal: 3,
    kind: 'assistant_text',
    phase: 'final_answer',
    status: 'completed',
    content: '本周三条主线都指向同一件事：推理更便宜、部署更轻。',
  },
];
const p0Settled: ChatItem = {
  ...base,
  id: 'p0-research',
  status: 'success',
  content: `${p0Items[0]!.content}${p0Items[3]!.content}`,
  items: p0Items,
};
setItemRunTiming(p0Settled, {
  runId: p0RunId,
  startedAt: 1_000,
  completedAt: 9_420,
  pausedDurationMs: 0,
  terminalObserved: true,
});

export const WorkedForFold: Story = {
  args: { item: p0Settled },
  play: async ({ canvasElement }) => {
    const page = within(canvasElement.ownerDocument.body);
    const fold = await page.findByTestId('ai-agent-phase');
    await expect(fold).toHaveTextContent('Worked for 8.4s');
    // The duration is part of the fold title, not a separate right-aligned node.
    await expect(page.queryByTestId('ai-turn-elapsed')).toBeNull();
    await userEvent.click(fold);
    await expect(page.findAllByTestId('ai-work-entry')).toHaveLength(2);
  },
};
