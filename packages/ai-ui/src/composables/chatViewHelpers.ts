/**
 * Chat view helper functions.
 *
 * Extracted from useAIChatView.ts to reduce composable size.
 */

import type { AIChatService } from './types';
import type { AIWorkflowRunView, AIConversationClientDTO } from '@memoflow/ai-contracts';
import { type IWorkflowRuntimeService } from '../ai-ui-host';
import { unwrap } from '@memoflow/transport-contracts/result';
import { aiUiHost } from '../ai-ui-host';

/** In-flight owner work blocks departure before consulting the native dirty guard. */
export async function canLeaveAIWorkflowReview(
  mode: string,
  activity: { goal: boolean; task: boolean; knowledge: boolean },
  leaveSurface: () => boolean | Promise<boolean>,
  notifyBusy: () => void,
): Promise<boolean> {
  const busy =
    mode === 'goal-create'
      ? activity.goal
      : mode === 'task-create'
        ? activity.task
        : mode === 'knowledge-capture'
          ? activity.knowledge
          : false;
  if (busy) {
    notifyBusy();
    return false;
  }
  return Boolean(await leaveSurface());
}

export type AIWorkflowRestoreErrorCode =
  | 'AI_WORKFLOW_RUNTIME_UNAVAILABLE'
  | 'AI_WORKFLOW_RUN_NOT_FOUND'
  | 'AI_WORKFLOW_CONVERSATION_MISMATCH';

/** A restore failure is explicit so callers cannot accidentally use a stale snapshot. */
export class AIWorkflowRestoreError extends Error {
  constructor(
    readonly code: AIWorkflowRestoreErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'AIWorkflowRestoreError';
  }
}

/**
 * Resolve a persisted run pointer through the authoritative runtime. The
 * local pointer is never treated as a workflow snapshot or fallback source.
 */
export async function loadAuthoritativeWorkflowRun(
  workflowRuntime: IWorkflowRuntimeService,
  conversationId: string,
  runId: string,
): Promise<AIWorkflowRunView> {
  let run: AIWorkflowRunView | null;
  try {
    run = await workflowRuntime.get({ runId });
  } catch {
    throw new AIWorkflowRestoreError(
      'AI_WORKFLOW_RUNTIME_UNAVAILABLE',
      `Workflow runtime unavailable while restoring ${runId}`,
    );
  }
  if (!run) {
    throw new AIWorkflowRestoreError(
      'AI_WORKFLOW_RUN_NOT_FOUND',
      `Workflow run ${runId} is not available for restore`,
    );
  }
  if (run.conversationId !== conversationId) {
    throw new AIWorkflowRestoreError(
      'AI_WORKFLOW_CONVERSATION_MISMATCH',
      `Workflow run ${runId} does not belong to conversation ${conversationId}`,
    );
  }
  return run;
}

/** Parameters for the onMounted initialization. */
export interface ChatViewInitContext {
  initRepository: () => Promise<unknown> | unknown;
  loadProviders: () => Promise<unknown>;
  loadConversationList: () => Promise<unknown>;
  syncSelectedModel: (key?: string) => void;
  getPersistedModelKey: () => string | undefined;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  selectConversation: (item: any) => Promise<void>;
  lastActiveConversationId: { value: string };
  conversationList: { value: Array<{ id: string; status?: 'Active' | 'Archived' }> };
  adjustComposerHeight: () => void;
  toastError: (msg: string) => void;
  translate: (key: string) => string;
  nextTick: () => Promise<void>;
}

/** Adjusts the composer textarea height based on content. */
export function adjustComposerHeight(getComposerTextarea: () => HTMLElement | null): void {
  const textarea = getComposerTextarea();
  if (!textarea) return;
  const styles = window.getComputedStyle(textarea);
  const lineHeight = Number.parseFloat(styles.lineHeight) || 24;
  const verticalPadding =
    Number.parseFloat(styles.paddingTop) + Number.parseFloat(styles.paddingBottom);
  const borderWidth =
    Number.parseFloat(styles.borderTopWidth) + Number.parseFloat(styles.borderBottomWidth);
  const minHeight = lineHeight * 2 + verticalPadding + borderWidth;
  const maxHeight = lineHeight * 5 + verticalPadding + borderWidth;
  textarea.style.height = 'auto';
  const nextHeight = Math.min(Math.max(textarea.scrollHeight, minHeight), maxHeight);
  textarea.style.height = `${nextHeight}px`;
  textarea.style.overflowY = textarea.scrollHeight > maxHeight ? 'auto' : 'hidden';
}

/** Renames the current conversation if the name changed. */
export async function maybeRenameConversation(
  name: string,
  currentTitle: string,
  conversationId: string | null,
  service: Pick<AIChatService, 'updateConversation'>,
  reload: (conversation: AIConversationClientDTO) => Promise<void>,
): Promise<boolean> {
  const nextName = name.trim();
  if (!nextName || nextName === currentTitle || !conversationId) return false;
  try {
    const conversation = unwrap(
      await service.updateConversation(conversationId, { name: nextName }),
    );
    await reload(conversation);
    return true;
  } catch (error) {
    console.warn('[AIChatView] failed to update conversation title', error);
    return false;
  }
}

/** Lifecycle hook bindings for the chat view. */
export interface ChatViewLifecycleContext {
  chatMessage: { value: string };
  chatTimeline: {
    value: Array<{ id: string; content: string; status?: string; role?: string }>;
  };
  scrollMessagesToBottom: (options?: { streaming?: boolean; force?: boolean }) => void;
  /** Pins a just-sent user message near the top, as T3 does for a new turn. */
  anchorMessagesToRow?: (rowId: string) => void;
  abortActiveStream: () => void;
  adjustComposerHeight: () => void;
}

/** Binds watchers and lifecycle hooks for the chat view. */
export function bindChatViewLifecycle(
  ctx: ChatViewLifecycleContext,
  hooks: {
    watch: (source: () => unknown, cb: () => void) => void;
    onBeforeUnmount: (cb: () => void) => void;
    nextTick: (cb: () => void) => void;
  },
): void {
  hooks.watch(
    () => ctx.chatMessage.value,
    () => hooks.nextTick(() => ctx.adjustComposerHeight()),
  );
  let previousTimeline = ctx.chatTimeline.value;
  let previousIds = previousTimeline.map((item) => item.id);
  hooks.watch(
    () =>
      ctx.chatTimeline.value
        .map((item) => `${item.id}:${item.content.length}:${item.status ?? ''}`)
        .join('|'),
    () => {
      const timeline = ctx.chatTimeline.value;
      // Sending appends the prompt and assistant placeholder in one mutation.
      // History hydration replaces the array and must not arm a new-turn anchor.
      if (
        timeline === previousTimeline &&
        previousIds.every((id, index) => timeline[index]?.id === id)
      ) {
        const prompt = timeline
          .slice(previousIds.length)
          .reverse()
          .find((item) => item.role === 'user');
        if (prompt) ctx.anchorMessagesToRow?.(prompt.id);
      }
      previousTimeline = timeline;
      previousIds = timeline.map((item) => item.id);
      ctx.scrollMessagesToBottom({ streaming: true });
    },
  );
  hooks.onBeforeUnmount(() => ctx.abortActiveStream());
}

/** Runs the onMounted initialization sequence. */
export async function initializeChatView(ctx: ChatViewInitContext): Promise<void> {
  // Never clear an editable composer after awaiting provider or registry requests.
  // The initial session reset belongs to the synchronous beginning of onMounted.
  ctx.lastActiveConversationId.value = localStorage.getItem('ai:last-conversation-id') || '';

  try {
    try {
      await ctx.initRepository();
    } catch (error) {
      console.warn('[AIChatView] failed to initialize repository context', error);
    }
    await ctx.loadProviders();
    ctx.syncSelectedModel(ctx.getPersistedModelKey());
    await ctx.loadConversationList();

    const activeConversations = ctx.conversationList.value.filter(
      (item) => item.status !== 'Archived',
    );
    const preferredConversation =
      activeConversations.find((item) => item.id === ctx.lastActiveConversationId.value) ||
      activeConversations[0] ||
      null;

    if (preferredConversation) {
      await ctx.selectConversation(preferredConversation);
    }
  } catch (error) {
    ctx.toastError(
      aiUiHost.translateResultError(error, ctx.translate, {
        fallbackKey: 'common.operationFailed',
      }),
    );
  }

  await ctx.nextTick();
  ctx.adjustComposerHeight();
}
