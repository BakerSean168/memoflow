// Ported from pingdotgg/t3code (MIT) at baseline 41f850fdd9ecfa85bd321955c8bf7ffa20e204c5; upstream path recorded in THIRD_PARTY_NOTICES.md.
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { PermissionResult } from '@anthropic-ai/claude-agent-sdk';
import type { LocalAgentRequest, LocalAgentRequestResponse } from '@memoflow/ai-contracts';
import type { NativeAgentRunInput } from '../../native-events';
import { NativeItemStream } from '../../native-item-stream';
import { nativeFailure } from '../../native-failure';
import { LocalAgentError } from '../../../../shared/local-agent-error';

/**
 * Port of T3 `apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts`
 * streaming/permission/session-state surface onto MemoFlow's event boundary.
 *
 * Preserved: SDK message frame vocabulary (`stream_event` text/tool blocks,
 * `assistant` fallback text, `user` tool results, `result` terminal status),
 * session-id binding and resume mismatch failure, anonymous text deltas, tool
 * activity labels, `AskUserQuestion` mapping and the canUseTool permission
 * contract (`allow`/`deny` with original input).
 *
 * Not ported: T3 orchestration DB, worktree/checkpoint/planning branches and
 * provider-side business authorization. The MemoFlow bridge remains the only
 * business grant; `PreToolUse` here only filters the authenticated bridge's
 * advertised tool names.
 */

const frameSchema = z
  .object({
    type: z.string(),
    session_id: z.string().optional(),
    parent_tool_use_id: z.string().nullable().optional(),
  })
  .passthrough();

const questionsSchema = z.object({
  questions: z
    .array(
      z.object({
        question: z.string().min(1).max(4000),
        options: z
          .array(z.object({ label: z.string().max(1000) }))
          .max(20)
          .optional(),
      }),
    )
    .min(1)
    .max(10),
});

const MAX_PENDING_REQUESTS = 16;

type PendingClaudeRequest = {
  request: LocalAgentRequest;
  answer: (response: LocalAgentRequestResponse['response'] | null) => void;
};

export class ClaudeTurnAdapter {
  readonly queue = new NativeItemStream();
  private readonly requests = new Map<string, PendingClaudeRequest>();
  private cancelled = false;
  private sessionId?: string;
  private streamed = false;

  get isCancelled(): boolean {
    return this.cancelled;
  }

  get boundSessionId(): string | undefined {
    return this.sessionId;
  }

  /** Consume the SDK's message stream until a terminal frame. */
  async consume(
    stream: AsyncIterable<unknown>,
    input: NativeAgentRunInput,
    fingerprint: string,
  ): Promise<void> {
    for await (const raw of stream) {
      if (this.cancelled) return;
      const frame = frameSchema.parse(raw);
      if (frame.session_id) {
        if (
          (input.nativeSessionId && frame.session_id !== input.nativeSessionId) ||
          (this.sessionId && this.sessionId !== frame.session_id)
        )
          throw new LocalAgentError('LOCAL_AGENT_SESSION_UNAVAILABLE');
        if (!this.sessionId) {
          this.sessionId = frame.session_id;
          this.queue.push({
            type: 'session',
            nativeSessionId: frame.session_id,
            accountFingerprint: fingerprint,
          });
        }
      }
      if (frame.parent_tool_use_id) continue;
      if (frame.type === 'stream_event') {
        const kind = z.object({ type: z.string() }).parse(frame.event).type;
        // message_delta carries stop/usage fields, not a content-block delta.
        if (kind !== 'content_block_delta' && kind !== 'content_block_start') continue;
        const event = z
          .object({
            type: z.string(),
            delta: z
              .object({ type: z.string(), text: z.string().max(200_000).optional() })
              .optional(),
            content_block: z
              .object({
                type: z.string(),
                id: z.string().optional(),
                name: z.string().max(500).optional(),
              })
              .optional(),
          })
          .parse(frame.event);
        if (
          event.type === 'content_block_delta' &&
          event.delta?.type === 'text_delta' &&
          event.delta.text
        ) {
          this.streamed = true;
          this.queue.push({ type: 'delta', content: event.delta.text });
        }
        if (
          event.type === 'content_block_start' &&
          event.content_block?.type === 'tool_use' &&
          event.content_block.id
        )
          this.queue.push({
            type: 'activity',
            toolCallId: event.content_block.id,
            label: event.content_block.name ?? 'Claude tool',
            state: 'running',
          });
      } else if (frame.type === 'assistant') {
        if (typeof frame.error === 'string') throw nativeFailure(frame.error);
        const message = z
          .object({
            content: z.array(
              z.object({ type: z.string(), text: z.string().max(200_000).optional() }),
            ),
          })
          .parse(frame.message);
        if (!this.streamed)
          for (const block of message.content)
            if (block.type === 'text' && block.text)
              this.queue.push({ type: 'delta', content: block.text });
        this.streamed = false;
        this.queue.finishText();
      } else if (frame.type === 'user') {
        const message = z.object({ content: z.unknown() }).parse(frame.message);
        const blocks = z
          .array(
            z.object({
              type: z.string(),
              tool_use_id: z.string().optional(),
              is_error: z.boolean().optional(),
            }),
          )
          .safeParse(message.content);
        if (blocks.success)
          for (const block of blocks.data)
            if (block.type === 'tool_result' && block.tool_use_id)
              this.queue.push({
                type: 'activity',
                toolCallId: block.tool_use_id,
                label: 'Claude tool',
                state: block.is_error ? 'failed' : 'completed',
              });
      } else if (frame.type === 'result') {
        if (frame.subtype !== 'success' || frame.is_error === true)
          throw nativeFailure(
            Array.isArray(frame.errors)
              ? frame.errors.filter((value) => typeof value === 'string').join('\n')
              : frame.subtype,
          );
        if (!this.sessionId) throw new LocalAgentError('LOCAL_AGENT_PROTOCOL_ERROR');
        this.queue.push({ type: 'completed' });
        return;
      }
    }
    if (!this.cancelled) throw new LocalAgentError('LOCAL_AGENT_PROTOCOL_ERROR');
  }

  /** `canUseTool` implementation: ask MemoFlow, never authorize business writes here. */
  async permission(
    name: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<PermissionResult> {
    if (this.cancelled || signal.aborted || this.requests.size >= MAX_PENDING_REQUESTS)
      return { behavior: 'deny', message: 'Request unavailable' };
    const requestId = randomUUID();
    let request: LocalAgentRequest;
    if (name === 'AskUserQuestion') {
      const parsed = questionsSchema.safeParse(args);
      if (!parsed.success) return { behavior: 'deny', message: 'Unsupported question' };
      request = {
        type: 'user_input',
        requestId,
        questions: parsed.data.questions.map((question, index) => ({
          id: String(index),
          prompt: question.question,
          options: question.options?.map((option) => option.label) ?? [],
        })),
      };
    } else
      request = {
        type: 'permission',
        operation: ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'].includes(name)
          ? 'edit'
          : name === 'Bash'
            ? 'command'
            : 'other',
        requestId,
        title: `${name}: ${JSON.stringify(args)}`.slice(0, 500),
      };
    let listener!: () => void;
    const response = await new Promise<LocalAgentRequestResponse['response'] | null>((resolve) => {
      listener = () => resolve(null);
      signal.addEventListener('abort', listener, { once: true });
      this.requests.set(requestId, { request, answer: resolve });
      this.queue.push({ type: 'request', request });
    });
    signal.removeEventListener('abort', listener);
    this.requests.delete(requestId);
    this.queue.push({
      type: 'request_resolved',
      requestId,
      resolution: response && !this.cancelled ? 'answered' : 'cancelled',
    });
    if (!response || this.cancelled) return { behavior: 'deny', message: 'Request cancelled' };
    if (response.type === 'permission')
      return response.decision === 'approve_once'
        ? { behavior: 'allow', updatedInput: args }
        : { behavior: 'deny', message: 'User declined' };
    if (request.type !== 'user_input') return { behavior: 'deny', message: 'Invalid response' };
    return {
      behavior: 'allow',
      updatedInput: {
        ...args,
        answers: Object.fromEntries(
          request.questions.map((question) => [
            question.prompt,
            response.answers
              .find((answer) => answer.questionId === question.id)
              ?.values.join(', ') ?? '',
          ]),
        ),
      },
    };
  }

  respond(id: string, response: LocalAgentRequestResponse['response']): boolean {
    const pending = this.requests.get(id);
    if (!pending || this.cancelled) return false;
    const request = pending.request;
    if (request.type !== response.type) return false;
    if (response.type === 'user_input') {
      if (
        request.type !== 'user_input' ||
        response.answers.length !== request.questions.length ||
        new Set(response.answers.map((answer) => answer.questionId)).size !==
          response.answers.length ||
        response.answers.some(
          (answer) => !request.questions.some((question) => question.id === answer.questionId),
        )
      )
        return false;
    }
    this.requests.delete(id);
    pending.answer(response);
    return true;
  }

  cancel(): void {
    this.cancelled = true;
    for (const pending of this.requests.values()) pending.answer(null);
    this.requests.clear();
    this.queue.push({ type: 'cancelled' });
  }

  close(): void {
    for (const pending of this.requests.values()) pending.answer(null);
    this.requests.clear();
  }
}
