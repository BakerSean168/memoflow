import { createSignal, type MastraDBMessage } from '@mastra/core/agent';
import { createHash, randomUUID } from 'node:crypto';
import {
  ASSISTANT_REASONING_MAX_CHARS,
  AssistantToolActivityViewSchema,
  AssistantApprovalReceiptSchema,
  AssistantRunOutcomeSchema,
  type AssistantApprovalReceipt,
  type AssistantRunOutcome,
  type AssistantToolActivityView,
  type AssistantRuntimeHistoryView,
} from '@memoflow/ai-contracts';
import { compareHistoryTimestamps } from '../../../shared/history-order';
import { projectAssistantToolDetail } from './assistant-activity-detail';
import type { AssistantConversationShellSource } from './assistant-conversation-shell.port';

type ThreadView = {
  id: string;
  resourceId: string;
  title?: string;
  metadata?: Record<string, unknown>;
};

interface AssistantMemoryPort {
  getThreadById(input: { threadId: string; resourceId?: string }): Promise<ThreadView | null>;
  createThread(input: {
    resourceId: string;
    threadId?: string;
    title?: string;
    metadata?: Record<string, unknown>;
  }): Promise<ThreadView>;
  deleteThread(threadId: string): Promise<void>;
  recall(input: { threadId: string; perPage: false }): Promise<{ messages: MastraDBMessage[] }>;
  saveMessages(input: { messages: MastraDBMessage[] }): Promise<unknown>;
  settled(): Promise<void>;
}

export class AssistantConversationUnavailableError extends Error {
  readonly code = 'ASSISTANT_CONVERSATION_NOT_FOUND';

  constructor() {
    super('Conversation unavailable');
    this.name = 'AssistantConversationUnavailableError';
  }
}

function productRole(message: MastraDBMessage): 'user' | 'assistant' | 'system' | undefined {
  if (message.role === 'user' || message.role === 'assistant' || message.role === 'system') {
    return message.role;
  }
  // AgentController persists native signal identity under content.metadata, not the row type.
  const signal = message.content.metadata?.signal;
  if (
    message.role === 'signal' &&
    signal !== null &&
    typeof signal === 'object' &&
    !Array.isArray(signal) &&
    'type' in signal &&
    signal.type === 'user'
  ) {
    return 'user';
  }
  return undefined;
}

function messageText(message: MastraDBMessage): string {
  return message.content.parts
    .filter(
      (part): part is typeof part & { type: 'text'; text: string } =>
        part.type === 'text' && 'text' in part && typeof part.text === 'string',
    )
    .map((part) => part.text)
    .join('');
}

/**
 * Reasoning the provider stored alongside the reply. Mastra keeps it as a
 * message part (`reasoning` in the v4 dialect, `text` in v5); older transcripts
 * simply have none, which is the degraded case, not an error.
 */
function messageReasoning(
  message: MastraDBMessage,
): { text: string; truncated: boolean } | undefined {
  const blocks = message.content.parts.flatMap((part) => {
    if (part.type !== 'reasoning') return [];
    const record = part as { reasoning?: unknown; text?: unknown };
    const text =
      typeof record.reasoning === 'string'
        ? record.reasoning
        : typeof record.text === 'string'
          ? record.text
          : undefined;
    return text?.trim() ? [text] : [];
  });
  const joined = blocks.join('\n\n');
  if (!joined) return undefined;
  return joined.length <= ASSISTANT_REASONING_MAX_CHARS
    ? { text: joined, truncated: false }
    : { text: joined.slice(0, ASSISTANT_REASONING_MAX_CHARS), truncated: true };
}

function messageToolActivities(message: MastraDBMessage): AssistantToolActivityView[] {
  const calls = new Map<string, AssistantToolActivityView>();
  for (const part of message.content.parts) {
    if (part.type !== 'tool-invocation') continue;
    const call = part.toolInvocation;
    // Only persisted results prove a terminal outcome. Never infer success
    // from a call that has no result (it may have been interrupted).
    if (call.state !== 'result' && call.state !== 'output-error' && call.state !== 'output-denied')
      continue;
    const result: unknown = 'result' in call ? call.result : undefined;
    const failed =
      call.state === 'output-error' ||
      ('isError' in call && call.isError === true) ||
      (result !== null && typeof result === 'object' && 'error' in result);
    const denied = call.state === 'output-denied' || call.approval?.approved === false;
    const detail = projectAssistantToolDetail({
      toolName: call.toolName,
      args: call.args,
      result,
    });
    const activity = AssistantToolActivityViewSchema.safeParse({
      toolCallId: call.toolCallId,
      toolName: call.toolName,
      state: denied ? 'denied' : failed ? 'failed' : 'completed',
      ...(detail ? { detail } : {}),
    });
    if (activity.success) calls.set(activity.data.toolCallId, activity.data);
  }
  return [...calls.values()].slice(-256);
}

function messageAttachments(message: MastraDBMessage) {
  return message.content.parts.flatMap((part) => {
    if (!part || typeof part !== 'object' || !('type' in part) || part.type !== 'file') return [];
    const record = part as Record<string, unknown>;
    const mediaType =
      typeof record.mediaType === 'string'
        ? record.mediaType
        : typeof record.mimeType === 'string'
          ? record.mimeType
          : 'application/octet-stream';
    const filename =
      typeof record.filename === 'string'
        ? record.filename
        : typeof record.name === 'string'
          ? record.name
          : undefined;
    return [{ mediaType, ...(filename ? { filename } : {}) }];
  });
}

/** Mastra Memory is the sole authoritative Assistant message/history store. */
export class AssistantHistoryService {
  private readonly openInFlight = new Map<string, Promise<void>>();

  constructor(
    private readonly memory: AssistantMemoryPort,
    private readonly shells: AssistantConversationShellSource,
  ) {}

  async ensureConversation(input: { identityId: string; conversationId: string }): Promise<void> {
    const key = `${input.identityId}\u0000${input.conversationId}`;
    const current = this.openInFlight.get(key);
    if (current) {
      await current;
      return;
    }
    const pending = this.open(input).finally(() => {
      if (this.openInFlight.get(key) === pending) this.openInFlight.delete(key);
    });
    this.openInFlight.set(key, pending);
    await pending;
  }

  async appendUserTurn(input: {
    identityId: string;
    conversationId: string;
    content: string;
  }): Promise<string> {
    await this.ensureConversation(input);
    const messageId = `workflow-user-${randomUUID()}`;
    await this.memory.saveMessages({
      messages: [
        createSignal({
          type: 'user',
          id: messageId,
          createdAt: new Date(),
          contents: input.content,
        }).toDBMessage({ threadId: input.conversationId, resourceId: input.identityId }),
      ],
    });
    await this.memory.settled();
    return messageId;
  }

  /** Runtime receipts live in the same canonical Memory, never in a second ledger. */
  async appendRuntimeRecord(input: {
    identityId: string;
    conversationId: string;
    approvalReceipt?: AssistantApprovalReceipt;
    runOutcome?: AssistantRunOutcome;
    toolActivities?: AssistantToolActivityView[];
  }): Promise<void> {
    await this.ensureConversation(input);
    const approvalReceipt =
      input.approvalReceipt && AssistantApprovalReceiptSchema.parse(input.approvalReceipt);
    const runOutcome = input.runOutcome && AssistantRunOutcomeSchema.parse(input.runOutcome);
    if (!approvalReceipt && !runOutcome) throw new Error('Runtime record has no outcome');
    const toolActivities = input.toolActivities?.map((item) =>
      AssistantToolActivityViewSchema.parse(item),
    );
    const key = createHash('sha256')
      .update(
        JSON.stringify([
          input.identityId,
          input.conversationId,
          approvalReceipt
            ? ['approval', approvalReceipt.runId, approvalReceipt.toolCallId]
            : ['run', runOutcome!.runId],
        ]),
      )
      .digest('hex');
    await this.memory.saveMessages({
      messages: [
        {
          id: `runtime-receipt-${key}`,
          role: 'assistant',
          type: 'text',
          threadId: input.conversationId,
          resourceId: input.identityId,
          createdAt: new Date(),
          content: {
            format: 2,
            parts: [{ type: 'data-memoflow-runtime', data: {} }],
            metadata: {
              memoFlowRuntime: { approvalReceipt, runOutcome, toolActivities },
            },
          },
        },
      ],
    });
    await this.memory.settled();
  }

  async listMessages(input: {
    identityId: string;
    conversationId: string;
  }): Promise<AssistantRuntimeHistoryView> {
    await this.ensureConversation(input);
    return this.readMessages(input);
  }

  /**
   * Read-only history projection with no thread provisioning.
   *
   * External readers must never create a thread as a side effect of reading;
   * callers own the existence check (the product shell is the authority).
   */
  async readMessages(input: {
    identityId: string;
    conversationId: string;
  }): Promise<AssistantRuntimeHistoryView> {
    const recalled = await this.memory.recall({ threadId: input.conversationId, perPage: false });
    const messages = recalled.messages
      .flatMap((message) => {
        const role = productRole(message);
        if (!role) return [];
        const record = message.content.metadata?.memoFlowRuntime;
        const metadata = record && typeof record === 'object' ? record : {};
        const approvalReceipt = AssistantApprovalReceiptSchema.safeParse(
          'approvalReceipt' in metadata ? metadata.approvalReceipt : undefined,
        ).data;
        const runOutcome = AssistantRunOutcomeSchema.safeParse(
          'runOutcome' in metadata ? metadata.runOutcome : undefined,
        ).data;
        const recordedTools = AssistantToolActivityViewSchema.array()
          .max(256)
          .safeParse('toolActivities' in metadata ? metadata.toolActivities : undefined).data;
        const toolActivities = recordedTools ?? messageToolActivities(message);
        const reasoning = messageReasoning(message);
        return [
          {
            ...(approvalReceipt ? { approvalReceipt } : {}),
            ...(runOutcome ? { runOutcome } : {}),
            ...(toolActivities.length ? { toolActivities } : {}),
            ...(reasoning ? { reasoning: reasoning.text } : {}),
            ...(reasoning?.truncated ? { reasoningTruncated: true } : {}),
            id: message.id,
            conversationId: input.conversationId,
            role,
            content: messageText(message),
            attachments: messageAttachments(message),
            createdAt: message.createdAt.getTime(),
          },
        ];
      })
      .sort((left, right) => compareHistoryTimestamps(left.createdAt, right.createdAt));
    return { conversationId: input.conversationId, messages };
  }

  async deleteConversation(input: {
    identityId: string;
    conversationId: string;
  }): Promise<boolean> {
    const thread = await this.memory.getThreadById({
      threadId: input.conversationId,
      resourceId: input.identityId,
    });
    if (!thread || thread.resourceId !== input.identityId) return false;
    await this.memory.deleteThread(input.conversationId);
    return true;
  }

  private async open(input: { identityId: string; conversationId: string }): Promise<void> {
    const thread = await this.memory.getThreadById({
      threadId: input.conversationId,
      resourceId: input.identityId,
    });
    if (thread) {
      if (thread.resourceId !== input.identityId) throw new AssistantConversationUnavailableError();
      return;
    }
    const shell = await this.shells.loadShell(input);
    if (!shell) throw new AssistantConversationUnavailableError();
    await this.memory.createThread({
      threadId: input.conversationId,
      resourceId: input.identityId,
      title: shell.title,
      metadata: {},
    });
  }
}
