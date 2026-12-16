import { installAiUiHost } from '@ai-ui-test-host/di/ai-ui-host';
installAiUiHost();
import { assert, describe, expect, it, vi } from 'vitest';
import { nextTick } from 'vue';
import { threadFindDocuments } from '../composables/threadFind';
import { selectMatch } from '../t3-parity/thread-find-selection';
import { flushPromises, mount } from '@vue/test-utils';
import { createI18n } from 'vue-i18n';
import {
  collectThreadFindRanges,
  observeThreadFindHighlights,
} from '../t3-parity/thread-find-highlights';
import AIMessagePanel from './AIMessagePanel.vue';
import AIComposerPendingUserInput from './AIComposerPendingUserInput.vue';
import { semanticElevationClass } from '@ai-ui-test-host/shared/constants/semantic-elevation';
import enAI from '@ai-ui-test-host/locales/en-US/aiAssistant';
import zhAI from '@ai-ui-test-host/locales/zh-CN/aiAssistant';
import { setItemRunTiming } from '../composables/agentActivity';
import { isTallEnoughToFold } from '../composables/useUserMessageFold';
import { setProductTimePreferences } from '@ai-ui-test-host/shared/utils/product-time';
import type { ChatItem } from '../composables/types';
import { resolveDisclosureRevealScrollDelta } from '../composables/useTimelineScrollAnchoring';

const i18n = createI18n({
  legacy: false,
  locale: 'en-US',
  messages: {
    'en-US': {
      aiAssistant: {
        activity: enAI.activity,
        local: {
          pending: 'Waiting',
          sending: 'Sending',
          answered: 'Answered',
          expired: 'Expired',
          answer: 'Send answer',
          chooseAnswer: 'Choose answer',
          otherAnswer: 'Other answer',
          selectAllThatApply: 'Select all that apply',
          previousQuestion: 'Previous question',
          nextQuestion: 'Next question',
          answeredQuestions: '{count} questions answered',
          question: 'Additional information requested',
          answerRequired: 'Choose an answer before sending.',
          cancel: 'Cancel',
        },
        dialogs: {
          chat: {
            you: 'You',
            assistant: 'Assistant',
            aborted: 'Stopped',
            sendFailed: 'Send failed',
          },
        },
        chatPage: {
          find: enAI.chatPage.find,
          welcomeTitle: 'What do you want to move forward today?',
          welcomeDescription: 'Pick a shortcut card.',
          noModel: {
            title: 'Start without AI',
            description: 'Create a goal or task now, or configure AI.',
            configure: 'Configure AI',
            createGoal: 'Create goal',
            quickTask: 'Quick task',
          },
          emptyTitle: 'Start',
          emptyDescription: 'Describe',
          context: { todayOverview: 'Today' },
          message: {
            copy: 'Copy',
            copied: 'Copied',
            copyPromptLink: 'Copy prompt link',
            showFullMessage: 'Show full message',
            showLess: 'Show less',
            yesterdayAt: 'yesterday at {time}',
          },
          tools: {
            approvalTitle: 'Tool approval',
            pending: 'Waiting for your decision',
            sending: 'Sending decision…',
            impact: 'This action can change workspace data.',
            approve: 'Approve',
            decline: 'Decline',
            capabilities: {
              knowledge_search: 'Searching knowledge',
              routine_create: 'Create a routine',
            },
          },
          toolIntro: {
            goalCreate: { title: 'Goal mode', description: 'Goal desc' },
            taskCreate: { title: 'Task mode', description: 'Task desc' },
            knowledgeQa: { title: 'QA mode', description: 'QA desc' },
            knowledgeCapture: { title: 'Note mode', description: 'Note desc' },
          },
          shortcuts: {
            chat: {
              title: 'Just chat',
              description: 'Chat desc',
              prefill: 'chat prefill',
            },
            goalCreate: {
              title: 'Plan a goal',
              description: 'Goal shortcut',
              prefill: 'goal prefill',
            },
            taskCreate: {
              title: 'Create a task',
              description: 'Task shortcut',
              prefill: 'task prefill',
            },
            knowledgeCapture: {
              title: 'Write a note',
              description: 'Note shortcut',
              prefill: 'note prefill',
            },
            knowledgeQa: {
              title: 'Ask KB',
              description: 'QA shortcut',
              prefill: 'qa prefill',
            },
          },
        },
      },
    },
  },
});

describe('AIMessagePanel (V2 §6.0 welcome)', () => {
  it('renders failed tool history and omits empty internal assistant bubbles', () => {
    const wrapper = mount(AIMessagePanel, {
      props: {
        toolMode: 'chat',
        timeline: [
          { id: 'empty', role: 'assistant', status: 'success', content: '' },
          {
            id: 'tool',
            role: 'assistant',
            status: 'error',
            content: '',
            toolActivities: [
              {
                toolCallId: 'call',
                toolName: 'routine_create',
                state: 'failed',
              },
            ],
          },
        ],
      },
      global: { plugins: [i18n] },
    });
    expect(wrapper.findAll('article')).toHaveLength(1);
    expect(wrapper.get('[data-testid="ai-tool-history"]').text()).toContain(
      'Failed to edit routine',
    );
  });
  it('keeps workflow recovery reachable inside the conversation', () => {
    const wrapper = mount(AIMessagePanel, {
      props: { toolMode: 'knowledge-qa', timeline: [] },
      slots: {
        'workflow-context': '<button data-testid="recover-workflow">Retry</button>',
      },
      global: { plugins: [i18n] },
    });
    expect(
      wrapper.get('[data-testid="ai-message-panel"] button[data-testid="recover-workflow"]').text(),
    ).toBe('Retry');
  });
  it('renders a localized interruption once with muted status and no send-failure alert', async () => {
    const locale = createI18n({
      legacy: false,
      locale: 'en-US',
      messages: {
        'en-US': { aiAssistant: enAI },
        'zh-CN': { aiAssistant: zhAI },
      },
    });
    const wrapper = mount(AIMessagePanel, {
      props: {
        toolMode: 'goal-create',
        timeline: [
          {
            id: 'run-status',
            role: 'assistant',
            status: 'interrupted',
            content: 'An interrupted request',
            workflowInterruption: {
              draftPreserved: true,
              failure: {
                code: 'RATE_LIMITED',
                message: 'PRIVATE_BODY',
                details: { limitKind: 'quota_exhausted' },
                retryHint: { kind: 'after', afterMs: 30000 },
              },
            },
          },
        ],
      },
      global: { plugins: [locale] },
    });
    expect(wrapper.findAll('[data-testid="ai-workflow-interruption"]')).toHaveLength(1);
    const status = wrapper.get('[data-testid="ai-workflow-interruption"]');
    expect(status.attributes('role')).toBe('status');
    expect(status.classes()).toContain('text-muted-foreground');
    expect(status.text()).toContain('insufficient quota');
    expect(wrapper.find('[role="alert"]').exists()).toBe(false);
    expect(wrapper.text()).not.toContain('PRIVATE_BODY');
    locale.global.locale.value = 'zh-CN';
    await wrapper.vm.$nextTick();
    expect(status.text()).toContain('配额不足');
    expect(status.text()).toContain('草稿已保留');
    wrapper.unmount();
  });
  it.each([false, true])(
    'renders workflow shortcuts with knowledge capture capability %s',
    (canCaptureKnowledge) => {
      const wrapper = mount(AIMessagePanel, {
        props: {
          timeline: [],
          toolMode: 'chat',
          canCaptureKnowledge,
        },
        global: { plugins: [i18n] },
      });

      expect(wrapper.find('[data-testid="ai-welcome-state"]').exists()).toBe(true);
      expect(wrapper.text()).toContain('What do you want to move forward today?');
      expect(wrapper.find('[data-testid="ai-welcome-entry-chat"]').exists()).toBe(false);
      expect(wrapper.find('[data-testid="ai-welcome-entry-goal-create"]').exists()).toBe(true);
      expect(wrapper.find('[data-testid="ai-welcome-entry-task-create"]').exists()).toBe(true);
      expect(wrapper.find('[data-testid="ai-welcome-entry-knowledge-capture"]').exists()).toBe(
        canCaptureKnowledge,
      );
      expect(wrapper.find('[data-testid="ai-welcome-entry-knowledge-qa"]').exists()).toBe(true);
      expect(
        wrapper.find('[data-testid="ai-welcome-state"] [data-testid="memoflow-ai-icon"]').exists(),
      ).toBe(false);
      expect(wrapper.find('[data-testid="ai-today-overview"]').exists()).toBe(false);
    },
  );

  it('hides today overview once messages exist and emits select-shortcut', async () => {
    const wrapper = mount(AIMessagePanel, {
      props: {
        timeline: [{ id: 'm1', role: 'user', content: 'hello' }],
        toolMode: 'chat',
        showWorkflowSurface: false,
      },
      global: { plugins: [i18n] },
    });

    expect(wrapper.find('[data-testid="ai-welcome-state"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="ai-today-overview"]').exists()).toBe(false);
    expect(wrapper.text()).toContain('hello');
  });

  it('renders raised user messages and a heading-only assistant row (T3 header structure)', () => {
    const wrapper = mount(AIMessagePanel, {
      props: {
        timeline: [
          { id: 'user-1', role: 'user', content: 'Hello' },
          { id: 'assistant-1', role: 'assistant', content: 'Hi' },
        ],
        toolMode: 'chat',
      },
      global: { plugins: [i18n] },
    });
    const messages = wrapper.findAll('article');
    expect(messages[0].get('div').classes()).toContain(semanticElevationClass('raised'));
    // The assistant head is an sr-only author heading, not an avatar or model chip.
    expect(messages[1].find('[data-testid="memoflow-ai-icon"]').exists()).toBe(false);
    expect(messages[1].find('[data-testid="ai-message-native-model"]').exists()).toBe(false);
    expect(messages[1].get('h3').classes()).toContain('sr-only');
    expect(messages[1].get('h3').text()).toBe('Assistant');
    wrapper.unmount();
  });

  it('renders a T3-style Ask User option card where single-select clicks answer after 200ms', async () => {
    const wrapper = mount(AIMessagePanel, {
      props: {
        timeline: [
          {
            id: 'assistant-ask',
            role: 'assistant',
            content: '',
            status: 'generating',
            askUserRequests: [
              {
                toolCallId: 'ask-1',
                runId: 'run-1',
                conversationId: 'conversation-1',
                question: 'Choose a target',
                options: [{ label: 'Near term' }, { label: 'Long term' }],
                selectionMode: 'single_select',
                status: 'pending',
              },
            ],
          },
        ],
        toolMode: 'chat',
      },
      global: { plugins: [i18n] },
    });
    expect(wrapper.get('[data-testid="ai-ask-user-request"]').text()).toContain('Choose a target');
    const options = wrapper.findAll('[data-testid="ai-ask-user-option"]');
    expect(options).toHaveLength(2);
    expect(options[0]?.attributes('role')).toBe('radio');
    await options[1]!.trigger('click');
    await new Promise((resolve) => setTimeout(resolve, 220));
    expect(wrapper.emitted('ask-user-answer')?.[0]).toMatchObject([
      { toolCallId: 'ask-1' },
      'Long term',
    ]);
    await wrapper.get('[data-testid="ai-ask-user-cancel"]').trigger('click');
    expect(wrapper.emitted('ask-user-cancel')?.[0]).toMatchObject([{ toolCallId: 'ask-1' }]);
    wrapper.unmount();
  });

  it('lets multi-select cards collect options and blocks an empty submission with a visible alert', async () => {
    const wrapper = mount(AIMessagePanel, {
      props: {
        timeline: [
          {
            id: 'assistant-ask-empty',
            role: 'assistant',
            content: '',
            status: 'generating',
            askUserRequests: [
              {
                toolCallId: 'ask-empty',
                runId: 'run-1',
                conversationId: 'conversation-1',
                question: 'Choose a target',
                options: [{ label: 'Near term' }, { label: 'Long term' }],
                selectionMode: 'multi_select',
                status: 'pending',
              },
            ],
          },
        ],
        toolMode: 'chat',
      },
      global: { plugins: [i18n] },
    });

    await wrapper.get('form').trigger('submit');
    expect(wrapper.emitted('ask-user-answer')).toBeUndefined();
    expect(wrapper.get('[role="alert"]').text()).toBe('Choose an answer before sending.');

    const options = wrapper.findAll('[data-testid="ai-ask-user-option"]');
    expect(options[0]?.attributes('role')).toBe('checkbox');
    await options[0]!.trigger('click');
    await options[1]!.trigger('click');
    expect(options[0]?.attributes('aria-checked')).toBe('true');
    await wrapper.get('form').trigger('submit');
    expect(wrapper.emitted('ask-user-answer')?.[0]).toMatchObject([
      { toolCallId: 'ask-empty' },
      ['Near term', 'Long term'],
    ]);
    expect(wrapper.find('[role="alert"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it('walks multiple questions one at a time and submits every answer together', async () => {
    vi.useFakeTimers();
    const questions = [
      {
        header: 'Approach',
        question: 'Which approach?',
        options: [{ label: 'Simple' }, { label: 'Safe' }],
        selectionMode: 'single_select' as const,
      },
      {
        header: 'Areas',
        question: 'Which areas?',
        options: [{ label: 'Chat' }, { label: 'Timeline' }],
        selectionMode: 'multi_select' as const,
      },
    ];
    const request = {
      toolCallId: 'ask-multi',
      runId: 'run-3',
      conversationId: 'conversation-1',
      question: questions[0]!.question,
      options: questions[0]!.options,
      selectionMode: 'single_select' as const,
      questions,
    };
    const wrapper = mount(AIMessagePanel, {
      props: {
        timeline: [
          {
            id: 'assistant-ask-multi',
            role: 'assistant',
            content: '',
            status: 'generating',
            askUserRequests: [{ ...request, status: 'pending' }],
          },
        ],
        toolMode: 'chat',
      },
      global: { plugins: [i18n] },
    });

    expect(wrapper.get('[data-testid="ai-ask-user-progress"]').text()).toBe('1/2');
    expect(wrapper.get('[data-testid="ai-ask-user-header"]').text()).toBe('Approach');
    // Single-select advances after T3's short optimistic pause.
    await wrapper.findAll('[data-testid="ai-ask-user-option"]')[0]!.trigger('click');
    await vi.advanceTimersByTimeAsync(200);
    expect(wrapper.get('[data-testid="ai-ask-user-progress"]').text()).toBe('2/2');
    expect(wrapper.get('[data-testid="ai-ask-user-header"]').text()).toBe('Areas');
    expect(wrapper.emitted('ask-user-answer')).toBeUndefined();

    const secondOptions = wrapper.findAll('[data-testid="ai-ask-user-option"]');
    await secondOptions[0]!.trigger('click');
    await secondOptions[1]!.trigger('click');
    await wrapper.get('[data-testid="ai-ask-user-submit"]').trigger('click');
    await wrapper.get('form').trigger('submit');
    expect(wrapper.emitted('ask-user-answer')?.[0]).toMatchObject([
      { toolCallId: 'ask-multi' },
      { 'Which approach?': 'Simple', 'Which areas?': ['Chat', 'Timeline'] },
    ]);
    wrapper.unmount();
    vi.useRealTimers();
  });

  it('accepts a free-text answer and collapses an answered question into a summary', async () => {
    const request = {
      toolCallId: 'ask-free',
      runId: 'run-2',
      conversationId: 'conversation-1',
      question: 'Which workspace should I update?',
      options: [{ label: 'Work' }, { label: 'Personal' }],
      selectionMode: 'single_select' as const,
    };
    const timelineFor = (status: 'pending' | 'answered') => [
      {
        id: 'assistant-ask-free',
        role: 'assistant' as const,
        content: '',
        status: 'generating' as const,
        askUserRequests: [{ ...request, status }],
      },
    ];
    const wrapper = mount(AIMessagePanel, {
      props: { timeline: timelineFor('pending'), toolMode: 'chat' },
      global: { plugins: [i18n] },
    });

    // Typing overrides option selection, mirroring T3's composer custom answer.
    await wrapper.get('[data-testid="ai-ask-user-free-text"]').setValue('Use the archive vault');
    expect(
      wrapper.findAll('[data-testid="ai-ask-user-option"]')[0]?.attributes('aria-checked'),
    ).toBe('false');
    await wrapper.get('form').trigger('submit');
    expect(wrapper.emitted('ask-user-answer')?.[0]).toMatchObject([
      { toolCallId: 'ask-free' },
      'Use the archive vault',
    ]);

    await wrapper.setProps({ timeline: timelineFor('answered') });
    const summary = wrapper.get('[data-testid="ai-ask-user-summary-toggle"]');
    expect(summary.text()).toContain('Which workspace should I update?');
    expect(summary.text()).toContain('Use the archive vault');
    expect(wrapper.find('[data-testid="ai-ask-user-history"]').exists()).toBe(false);
    await summary.trigger('click');
    expect(wrapper.get('[data-testid="ai-ask-user-history"]').text()).toContain(
      'Use the archive vault',
    );
    wrapper.unmount();
  });

  it('renders attachment-only user turns without synthetic placeholder text', () => {
    const wrapper = mount(AIMessagePanel, {
      props: {
        timeline: [
          {
            id: 'm-file',
            role: 'user',
            content: '',
            status: 'success',
            attachments: [{ mediaType: 'image/png', filename: 'screen.png' }],
          },
        ],
        toolMode: 'chat',
      },
      global: { plugins: [i18n] },
    });

    expect(wrapper.find('[data-testid="ai-message-attachment"]').text()).toContain('screen.png');
    expect(wrapper.text()).not.toContain('undefined');
    expect(wrapper.find('[data-testid="ai-welcome-state"]').exists()).toBe(false);
  });

  it('renders live image attachments as media and reveals time, copy and prompt link on hover', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    const createdAt = Date.now();
    const wrapper = mount(AIMessagePanel, {
      props: {
        timeline: [
          {
            id: 'm-image',
            role: 'user',
            content: 'What is in this screenshot?',
            status: 'success',
            createdAt,
            attachments: [
              {
                mediaType: 'image/png',
                filename: 'shot.png',
                previewDataUrl: 'data:image/png;base64,AAAA',
              },
            ],
          },
          { id: 'a-image', role: 'assistant', content: 'A chart.', status: 'success', createdAt },
        ],
        toolMode: 'chat',
      },
      global: { plugins: [i18n] },
    });

    // T3 Code renders the image itself; the metadata chip must not replace it.
    const image = wrapper.get('[data-testid="ai-message-image"]');
    expect(image.attributes('src')).toBe('data:image/png;base64,AAAA');
    expect(wrapper.find('[data-testid="ai-message-attachment"]').exists()).toBe(false);
    expect(
      wrapper.get('[data-testid="ai-user-message-time"]').text().trim().length,
    ).toBeGreaterThan(0);
    // The edit affordance was removed with the user's ruling; copy stays.
    expect(wrapper.find('[data-testid="ai-user-message-edit"]').exists()).toBe(false);
    expect(wrapper.get('[data-testid="ai-user-message-copy"]').exists()).toBe(true);
    await wrapper.get('[data-testid="ai-user-message-prompt-link"]').trigger('click');
    expect(writeText).toHaveBeenCalledTimes(1);
    const promptLink = new URL(String(writeText.mock.calls[0]![0]));
    expect(promptLink.searchParams.get('prompt')).toBe('What is in this screenshot?');
    expect(wrapper.get('[data-testid="ai-message-time"]').text().trim().length).toBeGreaterThan(0);
    expect(wrapper.get('[data-testid="ai-message-actions"]').classes()).toContain('min-h-6');
    wrapper.unmount();
  });

  it('renders a persisted image attachment as a metadata chip when no preview payload exists', () => {
    const wrapper = mount(AIMessagePanel, {
      props: {
        timeline: [
          {
            id: 'm-image-history',
            role: 'user',
            content: '',
            status: 'success',
            attachments: [{ mediaType: 'image/png', filename: 'shot.png' }],
          },
        ],
        toolMode: 'chat',
      },
      global: { plugins: [i18n] },
    });

    expect(wrapper.find('[data-testid="ai-message-image"]').exists()).toBe(false);
    expect(wrapper.get('[data-testid="ai-message-attachment"]').text()).toContain('shot.png');
    wrapper.unmount();
  });

  it('emits select-shortcut from welcome cards', async () => {
    const wrapper = mount(AIMessagePanel, {
      props: {
        timeline: [],
        toolMode: 'chat',
      },
      global: { plugins: [i18n] },
    });

    await wrapper.get('[data-testid="ai-welcome-entry-goal-create"]').trigger('click');
    expect(wrapper.emitted('select-shortcut')?.[0]).toEqual(['goal-create']);
  });

  it('offers configure AI and direct product actions when no model is available', async () => {
    const wrapper = mount(AIMessagePanel, {
      props: {
        timeline: [],
        toolMode: 'chat',
        hasModels: false,
      },
      global: { plugins: [i18n] },
    });

    expect(wrapper.find('[data-testid="ai-welcome-entry-chat"]').exists()).toBe(false);
    await wrapper.get('[data-testid="ai-welcome-configure-ai"]').trigger('click');
    await wrapper.get('[data-testid="ai-welcome-create-goal"]').trigger('click');
    await wrapper.get('[data-testid="ai-welcome-quick-task"]').trigger('click');

    expect(wrapper.emitted('configure-ai')).toHaveLength(1);
    expect(wrapper.emitted('create-goal')).toHaveLength(1);
    expect(wrapper.emitted('quick-task')).toHaveLength(1);
  });

  it('renders assistant Markdown and exposes a quiet copy action', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    const wrapper = mount(AIMessagePanel, {
      props: {
        timeline: [
          {
            id: 'm-assistant',
            role: 'assistant',
            content: '## Result\n\n- one\n- two',
            status: 'success',
          },
        ],
        toolMode: 'chat',
      },
      global: { plugins: [i18n] },
    });

    expect(wrapper.get('[data-testid="ai-message-markdown"] h2').text()).toBe('Result');
    expect(wrapper.findAll('[data-testid="ai-message-markdown"] li')).toHaveLength(2);
    const copy = wrapper.get('[data-testid="ai-message-copy"]');
    expect(copy.classes()).toContain('h-6');
    await copy.trigger('click');
    expect(writeText).toHaveBeenCalledWith('## Result\n\n- one\n- two');
  });

  it('shows workflow surface slot when requested', () => {
    const wrapper = mount(AIMessagePanel, {
      props: {
        timeline: [{ id: 'm1', role: 'user', content: 'plan a goal' }],
        toolMode: 'goal-create',
        showWorkflowSurface: true,
      },
      slots: {
        'workflow-surface': '<div data-testid="wf-slot">status</div>',
      },
      global: { plugins: [i18n] },
    });

    expect(wrapper.find('[data-testid="ai-workflow-message-surface"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="wf-slot"]').exists()).toBe(true);
  });
});

describe('Assistant inline tool decisions', () => {
  it('renders quiet static read activity and native accessible approval buttons with retry error', async () => {
    const approval = {
      toolCallId: 'w',
      toolName: 'routine_create' as const,
      category: 'edit' as const,
      risk: 'high' as const,
      conversationId: 'c',
      runId: 'r',
      status: 'pending' as const,
      errorMessage: 'Try again',
    };
    const wrapper = mount(AIMessagePanel, {
      props: {
        timeline: [
          {
            id: 'a',
            role: 'assistant',
            content: '',
            status: 'generating',
            toolActivity: {
              activityType: 'tool',
              toolCallId: 'read',
              toolName: 'knowledge_search',
              category: 'read',
              risk: 'low',
              state: 'running',
            },
            approvals: [approval],
          },
        ],
        toolMode: 'chat',
      },
      global: { plugins: [i18n] },
    });
    expect(wrapper.get('[data-testid="ai-agent-phase"]').attributes('role')).toBe('status');
    expect(wrapper.get('[data-testid="ai-agent-phase"]').text()).toContain('Waiting');
    const approve = wrapper.get('[data-testid="ai-tool-approve"]');
    expect(approve.element.tagName).toBe('BUTTON');
    expect(approve.classes().join(' ')).toContain('focus-visible:');
    expect(wrapper.get('[role="alert"]').text()).toBe('Try again');
    await approve.trigger('click');
    expect(wrapper.emitted('tool-decision')?.[0]).toEqual([approval, 'approve']);
    await wrapper.setProps({
      timeline: [
        {
          id: 'a',
          role: 'assistant',
          content: '',
          status: 'generating',
          approvals: [{ ...approval, status: 'sending', errorMessage: undefined }],
        },
      ],
    });
    expect(
      (wrapper.get('[data-testid="ai-tool-approve"]').element as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(
      (wrapper.get('[data-testid="ai-tool-decline"]').element as HTMLButtonElement).disabled,
    ).toBe(true);
    wrapper.unmount();
  });

  it('folds a settled same-run turn behind Worked for and restores its work on click', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    const receipt: ChatItem = {
      id: 'receipt-1',
      role: 'assistant',
      content: '',
      status: 'success',
      approvals: [
        {
          toolCallId: 'write-1',
          toolName: 'routine_create',
          category: 'edit',
          risk: 'high',
          conversationId: 'c',
          runId: 'run-9',
          status: 'approved',
        },
      ],
      toolActivities: [{ toolCallId: 'read-1', toolName: 'knowledge_search', state: 'completed' }],
    };
    const reply: ChatItem = {
      id: 'reply-9',
      role: 'assistant',
      content: 'All set.',
      status: 'success',
      toolActivities: [{ toolCallId: 'write-1', toolName: 'routine_create', state: 'completed' }],
    };
    setItemRunTiming(reply, {
      runId: 'run-9',
      startedAt: 1_000,
      completedAt: 4_500,
      pausedDurationMs: 0,
      terminalObserved: true,
    });

    const wrapper = mount(AIMessagePanel, {
      props: {
        timeline: [
          { id: 'u1', role: 'user', content: 'First prompt', status: 'success' },
          { id: 'u2', role: 'user', content: 'Second prompt', status: 'success' },
          receipt,
          reply,
        ],
        toolMode: 'chat',
      },
      global: { plugins: [i18n] },
    });

    // 2 grouped user messages + 1 aggregated assistant turn = 3 articles
    expect(wrapper.findAll('article')).toHaveLength(3);
    // T3 folds a settled turn's work — settled approvals included — behind
    // "Worked for"; the reply itself and the fold sentence stay visible.
    expect(wrapper.find('[data-testid="ai-tool-approval"]').exists()).toBe(false);
    const fold = wrapper.get('[data-testid="ai-agent-phase"]');
    expect(fold.text()).toBe('Worked for 3.5s');
    expect(fold.attributes('aria-label')).toBe('Worked for 3.5s');
    expect(wrapper.find('[data-testid="ai-turn-elapsed"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="ai-agent-history"]').exists()).toBe(false);
    expect(wrapper.text()).toContain('All set.');

    // Clicking the fold restores the turn's work behind its tool group.
    await fold.trigger('click');
    expect(wrapper.get('[data-testid="ai-agent-phase"]').attributes('aria-expanded')).toBe('true');
    expect(wrapper.get('[data-testid="ai-work-group-toggle"]').text()).toContain('3 tool calls');
    await wrapper.get('[data-testid="ai-work-group-toggle"]').trigger('click');
    expect(wrapper.get('[data-testid="ai-tool-approval"]').text()).toContain('Create a routine');
    const toolRows = wrapper.findAll('[data-testid="ai-tool-history"]');
    expect(toolRows).toHaveLength(3);
    expect(toolRows[0]!.text()).toContain('Create a routine');
    expect(toolRows[1]!.text()).toContain('Searched knowledge');
    expect(toolRows[2]!.text()).toContain('Edited routine');
    // Expanding is stable across re-renders: a props refresh keeps it open.
    await wrapper.setProps({ timeline: [...wrapper.props('timeline')] });
    expect(wrapper.get('[data-testid="ai-agent-phase"]').attributes('aria-expanded')).toBe('true');

    // User message hover/focus copy action works. The grouped message renders a
    // side-floating copy beside its bubble plus the inline fallback.
    const userCopies = wrapper.findAll('[data-testid="ai-user-message-copy"]');
    expect(userCopies).toHaveLength(3);
    expect(wrapper.findAll('[data-testid="ai-user-message-meta-float"]')).toHaveLength(1);
    await userCopies[0]!.trigger('click');
    expect(writeText).toHaveBeenCalledWith('First prompt');
    wrapper.unmount();
  });
});

function setProductTimeStyle(timeStyle: '12h' | '24h') {
  setProductTimePreferences({
    presentation: {
      theme: 'auto',
      language: 'en-US',
      accent: 'brand-gold',
      lightAccent: 'brand-gold',
      darkAccent: 'brand-gold',
    },
    regional: { timeZone: 'UTC', dateStyle: 'medium', timeStyle, weekStartsOn: 1 },
  });
}

describe('message timestamps', () => {
  afterEach(() => setProductTimeStyle('24h'));

  function mountUserMessage(createdAt: number) {
    return mount(AIMessagePanel, {
      props: {
        timeline: [
          { id: 'user-time', role: 'user', content: 'timed', status: 'success', createdAt },
        ],
        toolMode: 'chat',
      },
      global: { plugins: [i18n] },
    });
  }

  it('applies 12/24-hour changes immediately and keeps the full timestamp in the tooltip', async () => {
    setProductTimeStyle('24h');
    const createdAt = Date.now();
    const wrapper = mountUserMessage(createdAt);
    const time = wrapper.get('[data-testid="ai-user-message-time"]');
    expect(time.text().trim()).toMatch(/^\d{2}:\d{2}$/);
    expect(time.attributes('title')).toContain(String(new Date(createdAt).getUTCFullYear()));

    setProductTimeStyle('12h');
    await wrapper.vm.$nextTick();
    expect(wrapper.get('[data-testid="ai-user-message-time"]').text().trim()).toMatch(/(AM|PM)$/);
    wrapper.unmount();
  });

  it('shows yesterday and dated prefixes for older messages', () => {
    setProductTimeStyle('24h');
    const yesterday = mountUserMessage(Date.now() - 86_400_000);
    expect(yesterday.get('[data-testid="ai-user-message-time"]').text()).toMatch(
      /^yesterday at \d{2}:\d{2}$/,
    );
    yesterday.unmount();

    const older = mountUserMessage(Date.now() - 3 * 86_400_000);
    const olderText = older.get('[data-testid="ai-user-message-time"]').text();
    expect(olderText).not.toMatch(/^yesterday/);
    expect(olderText).toMatch(/\d{2}:\d{2}$/);
    older.unmount();
  });
});

describe('long user message fold', () => {
  it('folds only when the unclipped body is at least twice the clipped height', () => {
    expect(isTallEnoughToFold(351, 16)).toBe(false);
    expect(isTallEnoughToFold(352, 16)).toBe(true);
  });

  it('collapses a long message and expands it from the toggle', async () => {
    class FakeResizeObserver {
      constructor(private readonly callback: ResizeObserverCallback) {}
      observe() {
        this.callback(
          [{ borderBoxSize: [{ blockSize: 400, inlineSize: 600 }] } as ResizeObserverEntry],
          this as unknown as ResizeObserver,
        );
      }
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    const wrapper = mount(AIMessagePanel, {
      props: {
        timeline: [
          {
            id: 'user-long',
            role: 'user',
            content: Array.from({ length: 40 }, (_, index) => `Line ${index}`).join('\n'),
            status: 'success',
          },
        ],
        toolMode: 'chat',
      },
      global: { plugins: [i18n] },
    });
    await wrapper.vm.$nextTick();
    const body = wrapper.get('[data-testid="ai-user-message-body"]');
    expect(body.attributes('data-collapsible')).toBe('true');
    expect(body.attributes('data-collapsed')).toBe('true');
    expect(body.classes()).toContain('max-h-44');
    wrapper.vm.openFind();
    await nextTick();
    const search = wrapper.get('[data-testid="ai-thread-find-input"]');
    await search.setValue('missing');
    expect(body.attributes('data-collapsed')).toBe('true');
    const rect = vi
      .spyOn(Range.prototype, 'getBoundingClientRect')
      .mockReturnValue({ top: 380, bottom: 400 } as DOMRect);
    try {
      await search.setValue('Line 39');
      await nextTick();
      await nextTick();
      expect(body.attributes('data-collapsed')).toBe('false');
      wrapper.vm.closeFind();
      await nextTick();
      expect(body.attributes('data-collapsed')).toBe('true');
    } finally {
      rect.mockRestore();
    }
    await wrapper.get('[data-testid="ai-user-message-fold-toggle"]').trigger('click');
    expect(body.attributes('data-collapsed')).toBe('false');
    expect(body.classes()).not.toContain('max-h-44');
    vi.unstubAllGlobals();
    wrapper.unmount();
  });
});

describe('assistant terminal status', () => {
  it.each([
    ['interrupted', 'Interrupted', true],
    ['error', 'Failed', true],
    ['success', '', false],
  ] as const)('renders %s status badge semantics', (status, label, visible) => {
    const wrapper = mount(AIMessagePanel, {
      props: {
        timeline: [
          {
            id: `assistant-${status}`,
            role: 'assistant',
            content: 'Something happened',
            status,
          },
        ],
        toolMode: 'chat',
      },
      global: { plugins: [i18n] },
    });
    const badges = wrapper.findAll('[data-testid="ai-assistant-status-badge"]');
    if (!visible) {
      expect(badges).toHaveLength(0);
    } else {
      expect(badges).toHaveLength(1);
      expect(badges[0]!.text()).toBe(label);
      expect(badges[0]!.attributes('data-status')).toBe(status);
    }
    wrapper.unmount();
  });
});

// Geometry regression cases from T3's disclosure reveal contract.
describe('disclosure reading anchor', () => {
  it('reveals only the hidden portion while keeping the disclosure header visible', () => {
    expect(resolveDisclosureRevealScrollDelta(80, 580, 0, 500)).toBe(56);
    expect(resolveDisclosureRevealScrollDelta(200, 530, 0, 500)).toBe(30);
    expect(resolveDisclosureRevealScrollDelta(10, 800, 0, 500)).toBe(0);
    expect(resolveDisclosureRevealScrollDelta(80, 450, 0, 500)).toBe(0);
  });
});

// Issue #1129 B4: the floating composer covers the viewport bottom; the timeline
// reserves its measured height at the end of the observed log lane.
describe('floating composer end inset', () => {
  it('reserves the composer height after the last timeline row', () => {
    const wrapper = mount(AIMessagePanel, {
      props: {
        toolMode: 'chat',
        timeline: [{ id: 'answer', role: 'assistant', status: 'success', content: 'Done.' }],
        contentInsetEndAdjustment: 132,
      },
      global: { plugins: [i18n] },
    });
    const inset = wrapper.get('[data-testid="ai-timeline-composer-inset"]');
    expect((inset.element as HTMLElement).style.height).toBe('132px');
    expect(inset.attributes('aria-hidden')).toBe('true');
    // Last child of the observed lane: a height change triggers the scroll
    // anchoring's ResizeObserver and keeps the end pinned.
    const log = wrapper.get('[role="log"]');
    expect(log.element.lastElementChild).toBe(inset.element);
    wrapper.unmount();
  });

  it('omits the inset when the composer is not floating over the timeline', () => {
    const wrapper = mount(AIMessagePanel, {
      props: {
        toolMode: 'chat',
        timeline: [{ id: 'answer', role: 'assistant', status: 'success', content: 'Done.' }],
      },
      global: { plugins: [i18n] },
    });
    expect(wrapper.find('[data-testid="ai-timeline-composer-inset"]').exists()).toBe(false);
    wrapper.unmount();
  });
});

describe('composer question banner', () => {
  it('teleports to the composer, supports collapse, safe digit shortcuts and markdown previews', async () => {
    vi.useFakeTimers();
    const target = document.createElement('div');
    document.body.append(target);
    const request = {
      toolCallId: 'banner',
      runId: 'historical-run',
      conversationId: 'conversation',
      question: 'Choose',
      status: 'pending' as const,
      options: [{ label: 'First', preview: '**Details**' }],
    };
    const wrapper = mount(AIComposerPendingUserInput, {
      props: { request, target },
      global: { plugins: [i18n] },
    });
    try {
      expect(target.querySelector('[data-testid="ai-ask-user-request"]')).not.toBeNull();
      expect(target.querySelector('strong')?.textContent).toBe('Details');
      (target.querySelector('[data-testid="ai-ask-user-toggle"]') as HTMLButtonElement).click();
      await wrapper.vm.$nextTick();
      document.dispatchEvent(new KeyboardEvent('keydown', { key: '1', bubbles: true }));
      await vi.advanceTimersByTimeAsync(200);
      expect(wrapper.emitted('ask-user-answer')).toBeUndefined();
      (target.querySelector('[data-testid="ai-ask-user-toggle"]') as HTMLButtonElement).click();
      await wrapper.vm.$nextTick();
      const input = target.querySelector('input')!;
      input.dispatchEvent(new KeyboardEvent('keydown', { key: '1', bubbles: true }));
      await vi.advanceTimersByTimeAsync(200);
      expect(wrapper.emitted('ask-user-answer')).toBeUndefined();
      document.dispatchEvent(new KeyboardEvent('keydown', { key: '1', bubbles: true }));
      await vi.advanceTimersByTimeAsync(199);
      expect(wrapper.emitted('ask-user-answer')).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(wrapper.emitted('ask-user-answer')?.[0]).toEqual([request, 'First']);
      (target.querySelector('[data-testid="ai-ask-user-cancel"]') as HTMLButtonElement).click();
      await wrapper.vm.$nextTick();
      expect(wrapper.emitted('ask-user-cancel')?.[0]).toEqual([request]);
    } finally {
      wrapper.unmount();
      target.remove();
      vi.useRealTimers();
    }
  });
});

describe('conversation find', () => {
  it('matches T3 Unicode and whitespace offsets without joining separate Markdown blocks', () => {
    const row = document.createElement('article');
    row.dataset.scrollRow = 'r';
    row.innerHTML =
      '<div data-thread-find-text><p>İ Cafe\u0301   <b>“test”</b></p><p>next</p></div>';
    expect(
      collectThreadFindRanges(row, 'café "test"').map(({ range }) => range.toString()),
    ).toEqual(['Cafe\u0301   “test”']);
    expect(collectThreadFindRanges(row, '”next')).toEqual([]);
  });

  it('starts at the first visible message and wraps to older matches', async () => {
    const timeline: ChatItem[] = [
      { id: 'old', role: 'user', status: 'success', content: 'earlier match' },
      { id: 'new', role: 'user', status: 'success', content: 'visible match' },
    ];
    const wrapper = mount(AIMessagePanel, {
      attachTo: document.body,
      props: { timeline, toolMode: 'chat' },
      global: { plugins: [i18n] },
    });
    try {
      const rect = (top: number, bottom: number) => ({ top, bottom }) as DOMRect;
      vi.spyOn(wrapper.element, 'getBoundingClientRect').mockReturnValue(rect(50, 500));
      const rows = wrapper.findAll('article');
      vi.spyOn(rows[0]!.element, 'getBoundingClientRect').mockReturnValue(rect(0, 40));
      vi.spyOn(rows[1]!.element, 'getBoundingClientRect').mockReturnValue(rect(70, 130));
      const rangeRect = vi
        .spyOn(Range.prototype, 'getBoundingClientRect')
        .mockReturnValue(rect(80, 110));
      try {
        wrapper.vm.openFind();
        await nextTick();
        await wrapper.get('[data-testid="ai-thread-find-input"]').setValue('match');
        expect(wrapper.get('[data-testid="ai-thread-find-count"]').text()).toBe('2/2');
        await wrapper.get('form[role="search"]').trigger('submit');
        expect(wrapper.get('[data-testid="ai-thread-find-count"]').text()).toBe('1/2');
      } finally {
        rangeRect.mockRestore();
      }
    } finally {
      wrapper.unmount();
    }
  });

  it('finds earlier pages on demand and keeps the current hit as older matches arrive', async () => {
    const timeline: ChatItem[] = [
      { id: 'now', role: 'user', status: 'success', content: 'needle today' },
    ];
    const load = vi.fn(async (before: number) => ({
      timeline: [
        {
          id: String(before),
          role: 'assistant' as const,
          status: 'success' as const,
          content: 'old **needle** ' + before,
        },
      ],
      olderBeforeCreatedAt: before === 30 ? 10 : undefined,
    }));
    const wrapper = mount(AIMessagePanel, {
      attachTo: document.body,
      props: {
        timeline,
        toolMode: 'chat',
        conversationId: 'a',
        findHistory: { beforeCreatedAt: 30, load },
      },
      global: { plugins: [i18n] },
    });
    try {
      wrapper.vm.openFind();
      await nextTick();
      const input = wrapper.get('[data-testid="ai-thread-find-input"]');
      expect(load).not.toHaveBeenCalled();
      await input.setValue('needle');
      const count = wrapper.get('[data-testid="ai-thread-find-count"]');
      await vi.waitFor(() => expect(count.text()).toBe('3/3'));
      expect(load.mock.calls).toEqual([[30], [10]]);
      await input.trigger('keydown', { key: 'Enter' });
      await flushPromises();
      expect(count.text()).toBe('1/3');
      expect(wrapper.text()).toContain('old needle 10');
      await input.trigger('keydown', { key: 'Enter' });
      await flushPromises();
      expect(wrapper.text()).toContain('old needle 30');
      expect(wrapper.text()).not.toContain('old needle 10');
      expect(timeline).toHaveLength(1);
      wrapper.vm.closeFind();
      await nextTick();
      expect(wrapper.text()).not.toContain('old needle');
    } finally {
      wrapper.unmount();
    }
  });

  it('retries an incomplete scan and ignores results from a previous conversation', async () => {
    const timeline: ChatItem[] = [{ id: 'now', role: 'user', status: 'success', content: 'today' }];
    let resolve!: (page: { timeline: ChatItem[] }) => void;
    const load = vi
      .fn(
        () =>
          new Promise<{ timeline: ChatItem[] }>((done) => {
            resolve = done;
          }),
      )
      .mockRejectedValueOnce(new Error('unavailable'));
    const wrapper = mount(AIMessagePanel, {
      attachTo: document.body,
      props: {
        timeline,
        toolMode: 'chat',
        conversationId: 'a',
        findHistory: { beforeCreatedAt: 30, load },
      },
      global: { plugins: [i18n] },
    });
    try {
      wrapper.vm.openFind();
      await nextTick();
      await wrapper.get('[data-testid="ai-thread-find-input"]').setValue('old');
      await vi.waitFor(() =>
        expect(wrapper.find('[data-testid="ai-thread-find-retry"]').exists()).toBe(true),
      );
      await wrapper.get('[data-testid="ai-thread-find-retry"]').trigger('click');
      await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(2));
      await wrapper.setProps({ conversationId: 'b', findHistory: undefined });
      resolve({
        timeline: [{ id: 'old', role: 'user', status: 'success', content: 'old secret' }],
      });
      await flushPromises();
      expect(wrapper.text()).not.toContain('old secret');
      expect(wrapper.find('[data-thread-find-bar]').exists()).toBe(false);
    } finally {
      wrapper.unmount();
    }
  });

  it('keeps the selected occurrence while streaming and ignores composition shortcuts', async () => {
    const timeline: ChatItem[] = [
      { id: 'u', role: 'user', status: 'success', content: 'match match' },
      { id: 'a', role: 'assistant', status: 'generating', content: 'answer' },
    ];
    const wrapper = mount(AIMessagePanel, {
      attachTo: document.body,
      props: { timeline, toolMode: 'chat' },
      global: { plugins: [i18n] },
    });
    try {
      wrapper.vm.openFind();
      await nextTick();
      const input = wrapper.get('[data-testid="ai-thread-find-input"]');
      const count = wrapper.get('[data-testid="ai-thread-find-count"]');
      await input.setValue('match');
      await wrapper.get('form[role="search"]').trigger('submit');
      expect(count.text()).toBe('2/2');
      await wrapper.setProps({
        timeline: [timeline[0]!, { ...timeline[1]!, content: 'answer match' }],
      });
      await nextTick();
      expect(count.text()).toBe('2/3');
      await input.trigger('keydown', { key: 'Enter', shiftKey: true, isComposing: true });
      expect(count.text()).toBe('2/3');
      await input.trigger('keydown', { key: 'g', ctrlKey: true, shiftKey: true });
      expect(count.text()).toBe('1/3');
      await input.trigger('keydown', { key: 'Enter', shiftKey: true });
      expect(count.text()).toBe('3/3');
    } finally {
      wrapper.unmount();
    }
  });

  it('finds folded prose and tools, navigates all occurrences and restores disclosures on Escape', async () => {
    const timeline: ChatItem[] = [
      { id: 'u', role: 'user', status: 'success', content: 'Start' },
      {
        id: 'hidden',
        role: 'assistant',
        status: 'success',
        content: 'Needle **needle**',
        toolActivities: [{ toolCallId: 't', toolName: 'needle', state: 'completed' }],
      },
      {
        id: 'reply',
        role: 'assistant',
        status: 'success',
        content: 'Final answer',
        toolActivities: [{ toolCallId: 't2', toolName: 'other', state: 'completed' }],
      },
    ];
    for (const item of timeline.slice(1))
      setItemRunTiming(item, {
        runId: 'find-run',
        startedAt: 1000,
        completedAt: 4000,
        pausedDurationMs: 0,
        terminalObserved: true,
      });
    const wrapper = mount(AIMessagePanel, {
      attachTo: document.body,
      props: { timeline, toolMode: 'chat' },
      global: { plugins: [i18n] },
    });
    expect(wrapper.text()).not.toContain('Needle');
    const event = new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, cancelable: true });
    window.dispatchEvent(event);
    await nextTick();
    expect(event.defaultPrevented).toBe(true);
    const input = wrapper.get('[data-testid="ai-thread-find-input"]').element as HTMLInputElement;
    expect(document.activeElement).toBe(input);
    await wrapper.get('[data-testid="ai-thread-find-input"]').setValue('needle');
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true }));
    await nextTick();
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe('needle'.length);
    await nextTick();
    await nextTick();
    expect(wrapper.get('[data-testid="ai-thread-find-count"]').text()).toBe('1/3');
    expect(wrapper.get('[data-testid="ai-agent-phase"]').attributes('aria-expanded')).toBe('true');
    expect(wrapper.text()).toContain('Needle needle');
    await wrapper.get('form[role="search"]').trigger('submit');
    expect(wrapper.get('[data-testid="ai-thread-find-count"]').text()).toBe('2/3');
    await wrapper.get('form[role="search"]').trigger('submit');
    await nextTick();
    expect(wrapper.get('[data-testid="ai-thread-find-count"]').text()).toBe('3/3');
    expect(wrapper.find('[data-testid="ai-agent-history"]').exists()).toBe(true);
    const label = wrapper
      .findAll('[data-testid="ai-work-entry"] [data-thread-find-text]')
      .find((node) => node.text().includes('needle'))!
      .text();
    expect(label).not.toBe('needle');
    await wrapper.get('[data-testid="ai-thread-find-input"]').setValue(label);
    expect(wrapper.get('[data-testid="ai-thread-find-count"]').text()).toBe('1/1');
    await wrapper.get('[data-testid="ai-thread-find-input"]').setValue('needle');
    await wrapper.get('form[role="search"]').trigger('submit');
    await wrapper.get('form[role="search"]').trigger('submit');
    await wrapper.get('form[role="search"]').trigger('submit');
    expect(wrapper.get('[data-testid="ai-thread-find-count"]').text()).toBe('1/3');
    await wrapper.get('[data-testid="ai-thread-find-input"]').trigger('keydown', { key: 'Escape' });
    expect(wrapper.find('form[role="search"]').exists()).toBe(false);
    expect(wrapper.text()).not.toContain('Needle');
    wrapper.unmount();
  });

  it('paints cross-node matches once and clears both highlight sets', () => {
    const row = document.createElement('article');
    row.dataset.scrollRow = 'a';
    row.innerHTML =
      '<div data-thread-find-text>nee<strong>dle</strong> needle<button data-thread-find-ignore>needle</button></div>';
    expect(collectThreadFindRanges(row, 'needle').map(({ range }) => range.toString())).toEqual([
      'needle',
      'needle',
    ]);
    const container = document.createElement('div');
    container.append(row);
    const highlights = new Map<string, Set<Range>>();
    const view = document.defaultView!;
    const box = { top: 10, bottom: 20, height: 10 } as DOMRect;
    vi.spyOn(container, 'getBoundingClientRect').mockReturnValue(box);
    vi.spyOn(row, 'getBoundingClientRect').mockReturnValue(box);
    const rects = vi
      .spyOn(Element.prototype, 'getClientRects')
      .mockReturnValue([box] as unknown as DOMRectList);
    const bounds = vi.spyOn(Range.prototype, 'getBoundingClientRect').mockReturnValue(box);
    vi.stubGlobal('CSS', { highlights });
    vi.stubGlobal('Highlight', Set);
    let activeOccurrence = 1;
    const onActiveRange = vi.fn();
    const paint = observeThreadFindHighlights(container, 'needle', () => ({
      activeRowId: 'a',
      activeOccurrence,
      navigationId: activeOccurrence,
      onActiveRange,
    }));
    try {
      expect(view.CSS.highlights).toBe(highlights);
      expect(highlights.size).toBe(2);
      expect(highlights.get('memoflow-thread-find')?.size).toBe(1);
      const selected = () => [...highlights.get('memoflow-thread-find-active')!][0]!;
      const previous = selected();
      expect(previous.toString()).toBe('needle');
      activeOccurrence = 0;
      paint!.select();
      expect(selected()).not.toBe(previous);
      expect(selected().toString()).toBe('needle');
      expect(highlights.get('memoflow-thread-find')?.has(previous)).toBe(true);
      expect(onActiveRange).toHaveBeenLastCalledWith(selected());
    } finally {
      paint?.dispose();
      bounds.mockRestore();
      rects.mockRestore();
      vi.unstubAllGlobals();
    }
    expect(highlights.size).toBe(0);
    expect(
      threadFindDocuments(
        [{ rowId: 'a', runId: 't', groupId: null, texts: ['Needle needle'] }],
        'NEEDLE',
      )[0]?.count,
    ).toBe(2);
  });

  // T3 Code 1019012e5 ThreadFind.test.ts, with the Vue projection fixture.
  it('starts at the reading position and wraps when no later match exists', () => {
    const item = (rowId: string, _position: number, text: string) => ({
      rowId,
      texts: [text],
      runId: null,
      groupId: null,
    });
    const documents = threadFindDocuments(
      [
        item('first', 1, 'needle'),
        item('reading', 2, 'needle above, needle below'),
        item('between', 3, 'nothing'),
        item('last', 4, 'needle'),
        item('end', 5, 'nothing'),
      ],
      'needle',
    );
    const from = (entryId: string, occurrence = 0) =>
      selectMatch(documents, { start: { entryId, occurrence } });
    assert.equal(from('reading').activeIndex, 1);
    const below = from('reading', 1);
    assert.equal(below.activeIndex, 2);
    assert.equal(below.occurrence, 1);
    assert.equal(from('between').document?.entryId, 'last');
    assert.equal(from('reading', 2).activeIndex, 3);
    assert.equal(from('end').document?.entryId, 'first');
    assert.equal(from('missing').activeIndex, 0);
    const explicit = selectMatch(documents, {
      start: { entryId: 'last', occurrence: 0 },
      index: 1,
    });
    assert.equal(explicit.document?.entryId, 'reading');
  });
});
