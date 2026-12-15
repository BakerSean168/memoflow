import { afterEach, describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { createI18n } from 'vue-i18n';
import AIActivityTimeline from './AIActivityTimeline.vue';
import MemoFlowAiIcon from './MemoFlowAiIcon.vue';
import enAI from '@ai-ui-test-host/locales/en-US/aiAssistant';
import zhAI from '@ai-ui-test-host/locales/zh-CN/aiAssistant';
import { setItemRunTiming } from '../composables/agentActivity';
import type { ChatItem } from '../composables/types';

const item: ChatItem = {
  id: 'a',
  role: 'assistant',
  content: '',
  status: 'generating',
  activityUpdatedAt: 1000,
};

function render(timelineItem = item, locale = 'en-US', onTimelineUpdate = () => {}) {
  return mount(AIActivityTimeline, {
    props: { item: timelineItem },
    global: {
      mixins: [
        {
          updated() {
            if (this.$options.__name === 'AIActivityTimeline') onTimelineUpdate();
          },
        },
      ],
      plugins: [
        createI18n({
          legacy: false,
          locale,
          messages: {
            'en-US': { aiAssistant: enAI },
            'zh-CN': { aiAssistant: zhAI },
          },
        }),
      ],
    },
  });
}

afterEach(() => vi.useRealTimers());

describe('AIActivityTimeline', () => {
  // T3 59c38681 MessagesTimeline.browser.test.tsx:893; Vue render/click translation.
  it("keeps expanded tool output outside the row's toggle button", async () => {
    const wrapper = render({
      ...item,
      toolActivities: [
        {
          toolCallId: 'command',
          toolName: 'commandExecution',
          state: 'running',
          detail: { kind: 'command', command: 'TOOL_OUTPUT_MARKER' },
        },
      ],
    });
    try {
      const toggle = wrapper.get('[data-testid="ai-work-entry"]');
      await toggle.trigger('click');
      expect(toggle.attributes('aria-expanded')).toBe('true');
      const output = wrapper.get('pre');
      expect(output.text()).toContain('TOOL_OUTPUT_MARKER');
      expect(output.element.closest('button')).toBeNull();
      expect(output.element.closest('[role="button"]')).toBeNull();
      const controls = toggle.attributes('aria-controls');
      expect(controls).toBeTruthy();
      expect(wrapper.find(`[id="${controls}"]`).element.contains(output.element)).toBe(true);
      await toggle.trigger('click');
      expect(toggle.attributes('aria-controls')).toBeUndefined();
    } finally {
      wrapper.unmount();
    }
  });

  it('restores reasoning and safe tool details behind Worked for without empty historical disclosures', async () => {
    const settled: ChatItem = {
      id: 'detail-turn',
      role: 'assistant',
      status: 'success',
      content: 'No notes found.',
      createdAt: 1000,
      reasoning: 'Check **notes** first.',
      reasoningTruncated: true,
      toolActivities: [
        {
          toolCallId: 'search',
          toolName: 'knowledge_search',
          state: 'completed',
          detail: { kind: 'result', resultCount: 0 },
        },
        {
          toolCallId: 'create',
          toolName: 'routine_create',
          state: 'completed',
          detail: { kind: 'command', command: 'routine_create routineId=example', truncated: true },
        },
      ],
    };
    setItemRunTiming(settled, {
      runId: 'details',
      startedAt: 1000,
      completedAt: 4200,
      pausedDurationMs: 0,
      terminalObserved: true,
    });
    const wrapper = render(settled);
    expect(wrapper.get('[data-testid="ai-agent-phase"]').attributes('aria-label')).toBe(
      'Worked for 3.2s',
    );
    // F1: the duration lives inside the fold's own click target, not as a
    // separate right-aligned node.
    expect(wrapper.get('[data-testid="ai-agent-phase"]').text()).toBe('Worked for 3.2s');
    expect(wrapper.find('[data-testid="ai-turn-elapsed"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="ai-work-entry"]').exists()).toBe(false);
    await wrapper.get('[data-testid="ai-agent-phase"]').trigger('click');
    // T3 nests the tool group inside the expanded turn, so the group discloses next.
    expect(wrapper.get('[data-testid="ai-work-group-toggle"]').text()).toContain('3 tool calls');
    await wrapper.get('[data-testid="ai-work-group-toggle"]').trigger('click');
    expect(wrapper.findAll('[data-testid="ai-work-entry"]')).toHaveLength(3);
    expect(wrapper.findAll('[data-testid="ai-work-timestamp"]')).toHaveLength(3);
    for (const row of wrapper.findAll('[data-testid="ai-work-entry"]')) await row.trigger('click');
    expect(wrapper.get('[data-testid="ai-work-detail"] strong').text()).toBe('notes');
    expect(wrapper.text()).toContain('0 results');
    expect(wrapper.text()).toContain('routine_create routineId=example');
    expect(wrapper.text()).toContain('Content truncated');
    expect(wrapper.find('[data-testid="ai-turn-elapsed"]').exists()).toBe(false);
    wrapper.unmount();

    const historical = render({
      id: 'old',
      role: 'assistant',
      content: 'Reply only',
      status: 'success',
      reasoning: '  ',
    });
    expect(historical.find('[data-testid="ai-agent-phase"]').exists()).toBe(false);
    expect(historical.find('[data-testid="ai-work-entry"]').exists()).toBe(false);
    historical.unmount();
  });

  it('replays the B3a native-controller round as fold → Thought / search → reasoning / result count', async () => {
    // Public projection captured in B3a's deterministic Mastra controller round (#1138).
    const replay: ChatItem = {
      id: 'da14e0c2-cbef-4f2b-843b-3adb870e9024',
      role: 'assistant',
      status: 'success',
      content: 'No notes found.',
      reasoning: 'Check the notes first.',
      createdAt: 1795934764883,
      toolActivities: [
        {
          toolCallId: 'native-search',
          toolName: 'knowledge_search',
          state: 'completed',
          detail: { kind: 'result', resultCount: 0 },
        },
      ],
    };
    setItemRunTiming(replay, {
      runId: 'cbeaad71-854a-4fca-823f-a95fc5008103',
      startedAt: 1795934764851,
      completedAt: 1795934764958,
      pausedDurationMs: 0,
      terminalObserved: true,
    });
    const wrapper = render(replay);
    expect(wrapper.get('[data-testid="ai-agent-phase"]').attributes('aria-label')).toBe(
      'Worked for 107ms',
    );
    expect(wrapper.find('[data-testid="ai-work-detail"]').exists()).toBe(false);
    await wrapper.get('[data-testid="ai-agent-phase"]').trigger('click');
    await wrapper.get('[data-testid="ai-work-group-toggle"]').trigger('click');
    const entries = wrapper.findAll('[data-testid="ai-work-entry"]');
    expect(entries).toHaveLength(2);
    expect(entries[0]!.text()).toContain('Thought');
    for (const entry of entries) await entry.trigger('click');
    expect(wrapper.text()).toContain('Check the notes first.');
    expect(wrapper.text()).toContain('0 results');
    wrapper.unmount();
  });

  it('renders native reasoning and structured search items in provider order under the fold', async () => {
    // Same run order as the P0 codex-native-research-run fixture: commentary,
    // reasoning, searches, commentary, more searches, partial and final answers.
    const nativeItems: NonNullable<ChatItem['items']> = [
      {
        itemId: 'run:native:commentary-1',
        runId: 'native',
        providerItemId: 'commentary-1',
        ordinal: 0,
        kind: 'assistant_text',
        phase: 'commentary',
        status: 'completed',
        content: 'I will search first.',
      },
      {
        itemId: 'run:native:reasoning-1',
        runId: 'native',
        providerItemId: 'reasoning-1',
        ordinal: 1,
        kind: 'reasoning_summary',
        phase: 'unknown',
        status: 'completed',
        content: 'Check chip news before open models.',
      },
      {
        itemId: 'run:native:search-1',
        runId: 'native',
        providerItemId: 'search-1',
        ordinal: 2,
        kind: 'web_search',
        phase: 'unknown',
        status: 'completed',
        content: '',
        detail: { kind: 'search', query: 'AI chip ramp', resultCount: 2 },
      },
      {
        itemId: 'run:native:search-2',
        runId: 'native',
        providerItemId: 'search-2',
        ordinal: 3,
        kind: 'web_search',
        phase: 'unknown',
        status: 'completed',
        content: '',
        detail: { kind: 'search', query: 'open model release', resultCount: 2 },
      },
      {
        itemId: 'run:native:search-3',
        runId: 'native',
        providerItemId: 'search-3',
        ordinal: 4,
        kind: 'web_search',
        phase: 'unknown',
        status: 'completed',
        content: '',
        detail: { kind: 'search', query: 'inference billing', resultCount: 2 },
      },
      {
        itemId: 'run:native:final-1',
        runId: 'native',
        providerItemId: 'final-1',
        ordinal: 5,
        kind: 'assistant_text',
        phase: 'final_answer',
        status: 'completed',
        content: 'Final answer.',
      },
    ];
    const settled: ChatItem = {
      id: 'native-run',
      role: 'assistant',
      status: 'success',
      content: 'I will search first.Final answer.',
      // Legacy tool snapshots for the same run must not duplicate item rows.
      nativeActivities: [{ toolCallId: 'search-1', label: 'webSearch', state: 'completed' }],
      items: nativeItems,
    };
    const timing = {
      runId: 'native',
      startedAt: 1_000,
      completedAt: 9_420,
      pausedDurationMs: 0,
      terminalObserved: true,
    };
    setItemRunTiming(settled, timing);
    const live = render({
      ...item,
      id: settled.id,
      items: [
        ...nativeItems.slice(0, 2),
        {
          ...nativeItems[2]!,
          status: 'running',
          detail: { kind: 'search', query: 'AI chip ramp', resultCount: 0 },
        },
      ],
    });
    expect(live.get('[data-testid="ai-tool-activity"]').text()).toContain('Searching');
    await live.setProps({ item: settled });
    // Rehydrate the public snapshot in a fresh component, without local disclosure state.
    const replay: ChatItem = JSON.parse(JSON.stringify(settled));
    setItemRunTiming(replay, timing);
    for (const wrapper of [live, render(replay)]) {
      expect(wrapper.find('[data-testid="ai-tool-activity"]').exists()).toBe(false);

      expect(wrapper.get('[data-testid="ai-agent-phase"]').text()).toBe('Worked for 8.4s');
      expect(wrapper.find('[data-testid="ai-turn-elapsed"]').exists()).toBe(false);

      await wrapper.get('[data-testid="ai-agent-phase"]').trigger('click');
      await wrapper.get('[data-testid="ai-work-group-toggle"]').trigger('click');
      const entries = wrapper.findAll('[data-testid="ai-work-entry"]');
      expect(entries.map((entry) => entry.get('[data-thread-find-text]').text())).toEqual([
        'Thought',
        'Searched web search',
        'Searched web search',
        'Searched web search',
      ]);
      const details = [
        'Check chip news before open models.',
        'AI chip ramp',
        'open model release',
        'inference billing',
      ];
      for (const [index, entry] of entries.entries()) {
        await entry.trigger('click');
        const id = entry.attributes('aria-controls');
        expect(id).toBeTruthy();
        expect(wrapper.get(`[id="${id}"]`).text()).toContain(details[index]);
      }
      expect(wrapper.text()).toContain('2 results');
      // A single settled search group holds the reasoning fold plus tools, while
      // the fold label stays one continuous click target.
      expect(wrapper.findAll('[data-testid="ai-work-entry"]')).toHaveLength(4);
      wrapper.unmount();
    }
  });

  it.each([
    ['web_search', { kind: 'search' }, 'Result count unavailable'],
    ['web_search', { kind: 'search', resultCount: 0 }, '0 results'],
    ['file_change', { kind: 'file' }, 'File count unavailable'],
    ['file_change', { kind: 'file', changeCount: 0 }, '0 files changed'],
    ['command', { kind: 'command', command: 'example', truncated: true }, 'Content truncated'],
  ] as const)(
    'discloses only known counts and marks bounded previews %#',
    async (kind, detail, expected) => {
      const wrapper = render({
        ...item,
        items: [
          {
            itemId: 'run:native:item',
            runId: 'native',
            providerItemId: 'item',
            ordinal: 0,
            kind,
            phase: 'unknown',
            status: 'running',
            content: '',
            detail,
          },
        ],
      });
      try {
        await wrapper.get('[data-testid="ai-work-entry"]').trigger('click');
        const text = wrapper.get('[data-testid="ai-work-detail"]').text();
        expect(text).toContain(expected);
        if (expected.includes('unavailable')) expect(text).not.toContain('0');
      } finally {
        wrapper.unmount();
      }
    },
  );

  it('shows a running native search as visible work before the turn settles', () => {
    const wrapper = render({
      id: 'native-live',
      role: 'assistant',
      content: '',
      status: 'generating',
      items: [
        {
          itemId: 'run:native:search-live',
          runId: 'native',
          providerItemId: 'search-live',
          ordinal: 0,
          kind: 'web_search',
          phase: 'unknown',
          status: 'running',
          content: '',
          detail: { kind: 'search', query: 'live query', resultCount: 0 },
        },
      ],
    });
    expect(wrapper.get('[data-testid="ai-work-entry"] [data-thread-find-text]').text()).toBe(
      'Searching web search',
    );
    expect(wrapper.find('[data-testid="ai-tool-activity"]').exists()).toBe(false);
    expect(wrapper.findAll('[data-testid="ai-work-entry"]')).toHaveLength(1);
    wrapper.unmount();
  });

  it('uses a failure container and accessible failure indicator, with no empty detail button', () => {
    const wrapper = render({
      id: 'failed-detail',
      role: 'assistant',
      content: '',
      status: 'error',
      toolActivities: [{ toolCallId: 'f', toolName: 'knowledge_search', state: 'failed' }],
    });
    const failed = wrapper.get('[data-failed="true"]');
    expect(failed.classes()).toContain('border-destructive/30');
    expect(failed.get('[data-testid="ai-work-entry"]').attributes('aria-label')).toContain(
      'tool call failed',
    );
    expect(failed.get('[data-testid="ai-work-entry"]').element.tagName).toBe('DIV');
    expect(failed.find('[aria-expanded]').exists()).toBe(false);
    wrapper.unmount();
  });

  it('shows honest processing, silence thresholds and stops its clock after interruption', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1000);
    const wrapper = render();
    expect(wrapper.get('[role="status"]').text()).toBe('Processing');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(wrapper.text()).toContain('No new events for 30 seconds');
    await vi.advanceTimersByTimeAsync(90_000);
    expect(wrapper.text()).toContain('You can stop this run');
    await wrapper.setProps({ item: { ...item, status: 'interrupted' } });
    expect(wrapper.text()).toContain('Interrupted');
    expect(wrapper.text()).not.toContain('No new events');
    expect(vi.getTimerCount()).toBe(0);
    wrapper.unmount();
  });

  it('shows live Working timer via shared secondTick and drops it on a clean completion', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const timedItem: ChatItem = {
      id: 'timed-live',
      role: 'assistant',
      content: '',
      status: 'generating',
    };
    setItemRunTiming(timedItem, {
      runId: 'run-live',
      startedAt: 10_000,
      completedAt: null,
      pausedDurationMs: 0,
    });
    const updated = vi.fn();
    const wrapper = render(timedItem, 'en-US', updated);
    expect(wrapper.get('[data-testid="ai-agent-phase"]').text()).toBe('Working for 0s');
    await vi.advanceTimersByTimeAsync(3_000);
    expect(wrapper.get('[data-testid="ai-agent-phase"]').text()).toBe('Working for 3s');
    expect(vi.getTimerCount()).toBe(1);
    expect(updated).not.toHaveBeenCalled();

    const settled: ChatItem = { ...timedItem, status: 'success' };
    setItemRunTiming(settled, {
      runId: 'run-live',
      startedAt: 10_000,
      completedAt: 14_200,
      pausedDurationMs: 0,
      terminalObserved: true,
    });
    await wrapper.setProps({ item: settled });
    // T3 keeps only the reply's own timestamp once the turn completes.
    expect(wrapper.find('[data-testid="ai-agent-phase"]').exists()).toBe(false);
    expect(wrapper.text()).not.toContain('Worked for');
    expect(vi.getTimerCount()).toBe(0);
    wrapper.unmount();
  });

  it('shares a single timer across multiple mounted working timelines', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(5_000);
    const first: ChatItem = { id: 'w1', role: 'assistant', content: '', status: 'generating' };
    const second: ChatItem = { id: 'w2', role: 'assistant', content: '', status: 'generating' };
    setItemRunTiming(first, {
      runId: 'r1',
      startedAt: 5_000,
      completedAt: null,
      pausedDurationMs: 0,
    });
    setItemRunTiming(second, {
      runId: 'r2',
      startedAt: 2_000,
      completedAt: null,
      pausedDurationMs: 0,
    });

    const w1 = render(first, 'zh-CN');
    const w2 = render(second, 'zh-CN');
    expect(w1.get('[data-testid="ai-agent-phase"]').text()).toBe('已工作 0 秒');
    expect(w2.get('[data-testid="ai-agent-phase"]').text()).toBe('已工作 3 秒');
    expect(vi.getTimerCount()).toBe(1);
    w1.unmount();
    expect(vi.getTimerCount()).toBe(1);
    w2.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('shows concurrent tools behind the live work group and retains the failure on replay', async () => {
    const wrapper = render({
      ...item,
      nativeActivities: [
        { toolCallId: '1', label: 'commandExecution', state: 'running' },
        { toolCallId: '2', label: 'search', state: 'failed' },
      ],
    });
    // T3 keeps the run live on its latest running tool while the failed sibling
    // waits behind the same group disclosure.
    const live = wrapper.get('[data-testid="ai-tool-activity"]');
    expect(live.text()).toContain('Running commandExecution');
    expect(wrapper.get('[data-testid="ai-agent-recovery"]').text()).toContain('send a new message');
    await wrapper.get('[data-testid="ai-work-group-toggle"]').trigger('click');
    const history = wrapper.get('[data-testid="ai-agent-history"]');
    expect(history.text()).toContain('Running commandExecution');
    expect(history.text()).toContain('Failed to search search');

    await wrapper.setProps({
      item: { ...wrapper.props('item'), status: 'success' },
    });
    expect(wrapper.find('[data-testid="ai-tool-activity"]').exists()).toBe(false);
    await wrapper.get('[data-testid="ai-agent-phase"]').trigger('click');
    // The group opened above keeps its disclosure state across the settle.
    expect(wrapper.get('[data-testid="ai-agent-history"]').text()).toContain(
      'Stopped commandExecution',
    );
    expect(wrapper.get('[data-testid="ai-agent-history"]').text()).toContain(
      'Failed to search search',
    );
    wrapper.unmount();
  });

  it('shows localized stop badges for an interrupted turn and folds legacy completed work', async () => {
    const stoppedItem: ChatItem = {
      id: 'stopped-1',
      role: 'assistant',
      content: '',
      status: 'aborted',
    };
    setItemRunTiming(stoppedItem, {
      runId: 'run-stop',
      startedAt: 1_000,
      completedAt: 4_100,
      pausedDurationMs: 0,
      terminalObserved: true,
    });
    const stopped = render(stoppedItem, 'en-US');
    // T3 marks a stopped turn instead of folding its work away.
    expect(stopped.find('[data-testid="ai-agent-phase"]').exists()).toBe(false);
    expect(stopped.get('[data-testid="ai-turn-status-badge"]').text()).toBe('Cancelled');
    expect(stopped.get('[data-testid="ai-turn-elapsed"]').text()).toBe('3.1s');
    stopped.unmount();

    const legacyItem: ChatItem = {
      id: 'legacy-1',
      role: 'assistant',
      content: 'Done',
      status: 'success',
      toolActivities: [{ toolCallId: 't1', toolName: 'knowledge_search', state: 'completed' }],
    };
    const legacy = render(legacyItem, 'en-US');
    // Legacy completed turns fold their tool work without a fabricated duration.
    expect(legacy.get('[data-testid="ai-agent-phase"]').text()).toBe('Worked for');
    expect(legacy.find('[data-testid="ai-turn-elapsed"]').exists()).toBe(false);
    expect(legacy.find('[data-testid="ai-agent-history"]').exists()).toBe(false);
    expect(legacy.text()).not.toMatch(/\d+(ms|s|m|h)/);
    legacy.unmount();
  });

  it('renders localized paused instructions and an accessible bounded history', () => {
    const wrapper = render(
      {
        ...item,
        askUserRequests: [
          {
            toolCallId: 'q',
            question: 'Choose',
            conversationId: 'c',
            runId: 'r',
            status: 'pending',
          },
        ],
      },
      'zh-CN',
    );
    expect(wrapper.get('[role="status"]').text()).toBe('等待你的操作');
    expect(wrapper.text()).toContain('请使用下方的回答或授权控件继续');
    wrapper.unmount();
  });

  it('uses the optional SVG beam animation only while active and hides decoration from screen readers', async () => {
    const wrapper = mount(MemoFlowAiIcon, { props: { active: true } });
    expect(wrapper.attributes('aria-hidden')).toBe('true');
    expect(wrapper.find('.memoflow-ai-incoming').exists()).toBe(true);
    expect(wrapper.find('.memoflow-ai-outgoing').attributes('d')).toBe('M12 12H24');
    await wrapper.setProps({ active: false });
    expect(wrapper.find('.memoflow-ai-beams').exists()).toBe(false);
  });
});
