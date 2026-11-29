import { installAiUiHost } from '@ai-ui-test-host/di/ai-ui-host';
installAiUiHost();
import { createPinia, setActivePinia } from 'pinia';
import { useAppShellStore } from '@ai-ui-test-host/layouts/shell/useAppShellStore';
import { canLeaveBusinessSurface } from '@ai-ui-test-host/layouts/shell/surface-leave-protocol';
import { describe, expect, it, vi } from 'vitest';
import type { AIWorkflowRunView } from '@memoflow/ai-contracts';
import type { IWorkflowRuntimeService } from '@ai-ui-test-host/di/types';
import {
  bindChatViewLifecycle,
  AIWorkflowRestoreError,
  loadAuthoritativeWorkflowRun,
} from './chatViewHelpers';
import { canLeaveAIWorkflowReview } from './chatViewHelpers';
import { initializeChatView } from './chatViewHelpers';
import { maybeRenameConversation } from './chatViewHelpers';
import { ok, error } from '@memoflow/transport-contracts/result';

const confirmState = vi.hoisted(() => {
  let answer = false;
  const calls: unknown[] = [];
  return {
    calls,
    setAnswer(value: boolean) {
      answer = value;
    },
    reset() {
      answer = false;
      calls.length = 0;
    },
    call(options: unknown): Promise<boolean> {
      calls.push(options);
      return Promise.resolve(answer);
    },
  };
});

vi.mock('@memoflow/ui-vue-shadcn', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@memoflow/ui-vue-shadcn')>();
  return {
    ...actual,
    useConfirm: (options: unknown) => confirmState.call(options),
  };
});

describe('conversation title synchronization', () => {
  it('passes the saved title DTO to the sidebar rather than requiring a list round-trip', async () => {
    const conversation = { id: 'conv-1', name: 'Renamed', updatedAt: 20 };
    const service = {
      updateConversation: vi.fn().mockResolvedValue(ok(conversation)),
    };
    const sync = vi.fn(async () => {});
    await expect(maybeRenameConversation('Renamed', 'Old', 'conv-1', service, sync)).resolves.toBe(
      true,
    );
    expect(sync).toHaveBeenCalledWith(conversation);
  });
  it('does not update the sidebar when the rename fails', async () => {
    const service = {
      updateConversation: vi.fn().mockResolvedValue(error('SERVICE_UNAVAILABLE', 'Unavailable')),
    };
    const sync = vi.fn(async () => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await expect(
        maybeRenameConversation('Renamed', 'Old', 'conv-1', service, sync),
      ).resolves.toBe(false);
      expect(sync).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});

describe('workflow conversation departure', () => {
  it.each([
    { mode: 'goal-create', module: 'goal', route: '/goals?dialog=goal' },
    { mode: 'task-create', module: 'task', route: '/tasks?dialog=task' },
    {
      mode: 'knowledge-capture',
      module: 'repository',
      route: '/repository',
    },
  ] as const)(
    'integrates $mode with the real shell dirty/busy protocol',
    async ({ mode, module, route }) => {
      confirmState.reset();
      setActivePinia(createPinia());
      const shell = useAppShellStore();
      shell.openTab({ module, route, title: 'Review', intent: 'deeplink' });
      const tabId = shell.activeTabId;
      const originalConfirm = window.confirm;
      const nativeConfirm = vi.fn(() => false);
      window.confirm = nativeConfirm;
      const activity = { goal: false, task: false, knowledge: false };
      const leave = () =>
        canLeaveAIWorkflowReview(
          mode,
          activity,
          () => canLeaveBusinessSurface((key) => key),
          vi.fn(),
        );
      shell.setSurfaceStatus('dirty');
      confirmState.setAnswer(false);
      await expect(leave()).resolves.toBe(false);
      expect(confirmState.calls).toHaveLength(1);
      expect(shell.activeTabId).toBe(tabId);
      expect(shell.surfaceStatus).toBe('dirty');
      confirmState.setAnswer(true);
      await expect(leave()).resolves.toBe(true);
      // Approval permits only this departure; the owner's draft remains dirty.
      expect(shell.surfaceStatus).toBe('dirty');
      shell.setSurfaceStatus('busy');
      await expect(leave()).resolves.toBe(false);
      expect(nativeConfirm).not.toHaveBeenCalled();
      expect(shell.activeTabId).toBe(tabId);
      window.confirm = originalConfirm;
    },
  );

  it.each(['goal-create', 'task-create', 'knowledge-capture'] as const)(
    'protects %s busy and dirty native review',
    async (mode) => {
      const leaveSurface = vi.fn().mockResolvedValue(false);
      const notifyBusy = vi.fn();
      const activity = { goal: false, task: false, knowledge: false };
      await expect(
        canLeaveAIWorkflowReview(mode, activity, leaveSurface, notifyBusy),
      ).resolves.toBe(false);
      expect(leaveSurface).toHaveBeenCalledOnce();
      leaveSurface.mockClear();
      activity[mode === 'goal-create' ? 'goal' : mode === 'task-create' ? 'task' : 'knowledge'] =
        true;
      await expect(
        canLeaveAIWorkflowReview(mode, activity, leaveSurface, notifyBusy),
      ).resolves.toBe(false);
      expect(notifyBusy).toHaveBeenCalledOnce();
      expect(leaveSurface).not.toHaveBeenCalled();
      activity.goal = activity.task = activity.knowledge = false;
      leaveSurface.mockResolvedValue(true);
      await expect(
        canLeaveAIWorkflowReview(mode, activity, leaveSurface, notifyBusy),
      ).resolves.toBe(true);
    },
  );
});

function makeRun(conversationId = 'conversation-1'): AIWorkflowRunView {
  return {
    runId: 'run-1',
    conversationId,
    kind: 'goal.create',
    status: 'suspended',
    suspension: {
      type: 'clarification_required',
      questions: ['What matters?'],
      round: 1,
    },
    createdAt: 1,
    updatedAt: 2,
  };
}

function runtime(get: ReturnType<typeof vi.fn>): IWorkflowRuntimeService {
  return {
    get,
    start: vi.fn(),
    resume: vi.fn(),
    list: vi.fn(),
    cancel: vi.fn(),
  };
}

describe('loadAuthoritativeWorkflowRun', () => {
  it('hydrates through get and rejects an unknown pointer without list fallback', async () => {
    const get = vi.fn().mockResolvedValue(null);
    const service = runtime(get);

    await expect(
      loadAuthoritativeWorkflowRun(service, 'conversation-1', 'run-1'),
    ).rejects.toMatchObject({
      code: 'AI_WORKFLOW_RUN_NOT_FOUND',
    });
    expect(get).toHaveBeenCalledWith({ runId: 'run-1' });
    expect(service.list).not.toHaveBeenCalled();
  });

  it('reports runtime unavailability instead of exposing a stale local projection', async () => {
    const get = vi.fn().mockRejectedValue(new Error('runtime offline'));

    await expect(
      loadAuthoritativeWorkflowRun(runtime(get), 'conversation-1', 'run-1'),
    ).rejects.toEqual(
      expect.objectContaining({
        name: 'AIWorkflowRestoreError',
        code: 'AI_WORKFLOW_RUNTIME_UNAVAILABLE',
      } satisfies Partial<AIWorkflowRestoreError>),
    );
  });

  it('rejects a run returned for another conversation', async () => {
    const get = vi.fn().mockResolvedValue(makeRun('other-conversation'));

    await expect(
      loadAuthoritativeWorkflowRun(runtime(get), 'conversation-1', 'run-1'),
    ).rejects.toMatchObject({
      code: 'AI_WORKFLOW_CONVERSATION_MISMATCH',
    });
  });

  it('returns the authoritative suspended HITL run unchanged', async () => {
    const authoritative = makeRun();
    const get = vi.fn().mockResolvedValue(authoritative);

    await expect(
      loadAuthoritativeWorkflowRun(runtime(get), 'conversation-1', 'run-1'),
    ).resolves.toBe(authoritative);
  });
});

describe('conversation archive startup', () => {
  it.each([false, true])(
    'never reopens an archived last-active conversation (active available: %s)',
    async (hasActive) => {
      localStorage.setItem('ai:last-conversation-id', 'archived');
      const selectConversation = vi.fn(async () => {});
      try {
        await initializeChatView({
          initRepository: vi.fn(),
          loadProviders: vi.fn(async () => {}),
          loadConversationList: vi.fn(async () => {}),
          syncSelectedModel: vi.fn(),
          getPersistedModelKey: () => undefined,
          selectConversation,
          lastActiveConversationId: { value: '' },
          conversationList: {
            value: [
              { id: 'archived', status: 'Archived' },
              ...(hasActive ? [{ id: 'active', status: 'Active' as const }] : []),
            ],
          },
          adjustComposerHeight: vi.fn(),
          toastError: vi.fn(),
          translate: (key) => key,
          nextTick: async () => {},
        });
        if (hasActive)
          expect(selectConversation).toHaveBeenCalledWith({ id: 'active', status: 'Active' });
        else expect(selectConversation).not.toHaveBeenCalled();
      } finally {
        localStorage.removeItem('ai:last-conversation-id');
      }
    },
  );
});

describe('new-turn scroll anchor lifecycle', () => {
  it('anchors a prompt appended with its assistant placeholder and skips history replacement', () => {
    const callbacks: Array<() => void> = [];
    const anchorMessagesToRow = vi.fn();
    const ctx = {
      chatMessage: { value: '' },
      chatTimeline: { value: [] as Array<{ id: string; role: string; content: string }> },
      anchorMessagesToRow,
      scrollMessagesToBottom: vi.fn(),
      abortActiveStream: vi.fn(),
      adjustComposerHeight: vi.fn(),
    };
    bindChatViewLifecycle(ctx, {
      watch: (_source, callback) => {
        callbacks.push(callback);
      },
      nextTick: (callback) => callback(),
      onBeforeUnmount: () => {},
    });
    ctx.chatTimeline.value.push(
      { id: 'prompt', role: 'user', content: 'Hello' },
      { id: 'reply', role: 'assistant', content: '' },
    );
    callbacks[1]!();
    expect(anchorMessagesToRow).toHaveBeenCalledExactlyOnceWith('prompt');
    ctx.chatTimeline.value = [{ id: 'history', role: 'user', content: 'Old prompt' }];
    callbacks[1]!();
    expect(anchorMessagesToRow).toHaveBeenCalledTimes(1);
  });
});
