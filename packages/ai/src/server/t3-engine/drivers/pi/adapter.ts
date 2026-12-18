// Ported from pingdotgg/t3code (MIT) at baseline 41f850fdd9ecfa85bd321955c8bf7ffa20e204c5; upstream path recorded in THIRD_PARTY_NOTICES.md.
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { LocalAgentRequest, LocalAgentRequestResponse } from '@memoflow/ai-contracts';
import { NativeItemStream } from '../../native-item-stream';
import { LocalAgentError } from '../../../../shared/local-agent-error';
import { nativeFailure } from '../../native-failure';

/**
 * Port of T3 `packages/provider-pi/src/server/adapter.ts` event/request
 * mapping onto MemoFlow's normalized event boundary.
 *
 * Preserved: message text deltas, message-end/agent-settled terminal status,
 * tool execution activity, `extension_ui_request` confirm/input/editor/select
 * mapping, per-request timeout with `cancelled` resolution, and the strict
 * single-question answer contract. Unsupported UI methods are cancelled, not
 * silently dropped.
 *
 * Capability boundary: Pi's extension UI offers one question with optional
 * options; multi-question and multi-select are not advertised and must not be
 * faked. Business writes are authorized by the bridge, not by this adapter.
 */

const MAX_PENDING_REQUESTS = 16;

export interface PiEventPort {
  notify(method: string, value: unknown): void;
}

type PendingPiRequest = {
  wireId: string;
  request: LocalAgentRequest;
  method: string;
  timer?: ReturnType<typeof setTimeout>;
};

export class PiTurnAdapter {
  readonly queue = new NativeItemStream();
  private readonly requests = new Map<string, PendingPiRequest>();
  private cancelled = false;
  private terminalFailure?: LocalAgentError;

  get isCancelled(): boolean {
    return this.cancelled;
  }

  notification(type: string, value: unknown, port: PiEventPort): void {
    if (this.cancelled) return;
    if (type === 'message_update') {
      const event = z
        .object({
          assistantMessageEvent: z.object({
            type: z.string(),
            delta: z.string().max(200_000).optional(),
          }),
        })
        .parse(value).assistantMessageEvent;
      if (event.type === 'text_delta' && event.delta)
        this.queue.push({ type: 'delta', content: event.delta });
    } else if (type === 'message_end') {
      this.queue.finishText();
      const message = z
        .object({
          message: z.object({
            role: z.string(),
            stopReason: z.string().optional(),
            errorMessage: z.string().optional(),
          }),
        })
        .parse(value).message;
      if (message.role === 'assistant')
        this.terminalFailure =
          message.stopReason === 'error' || message.stopReason === 'aborted'
            ? nativeFailure(message.errorMessage)
            : undefined;
    } else if (type === 'agent_settled') {
      if (this.terminalFailure) this.queue.fail(this.terminalFailure);
      else this.queue.push({ type: 'completed' });
    } else if (type === 'tool_execution_start' || type === 'tool_execution_end') {
      const event = z
        .object({
          toolCallId: z.string(),
          toolName: z.string().max(500),
          isError: z.boolean().optional(),
        })
        .parse(value);
      this.queue.push({
        type: 'activity',
        toolCallId: event.toolCallId,
        label: event.toolName,
        state: type === 'tool_execution_start' ? 'running' : event.isError ? 'failed' : 'completed',
      });
    } else if (type === 'extension_ui_request') {
      const event = z
        .object({
          id: z.string(),
          method: z.string(),
          title: z.string().max(4000).optional(),
          message: z.string().max(4000).optional(),
          options: z.array(z.string().max(1000)).max(20).optional(),
          timeout: z.number().finite().nonnegative().optional(),
        })
        .parse(value);
      if (
        ['notify', 'setStatus', 'setWidget', 'setTitle', 'set_editor_text'].includes(event.method)
      )
        return;
      if (
        this.requests.size >= MAX_PENDING_REQUESTS ||
        !['confirm', 'input', 'editor', 'select'].includes(event.method)
      ) {
        port.notify('extension_ui_response', { id: event.id, cancelled: true });
        return;
      }
      const requestId = randomUUID();
      const request: LocalAgentRequest =
        event.method === 'confirm'
          ? {
              type: 'permission',
              requestId,
              title: `${event.title ?? 'Pi'} ${event.message ?? ''}`.slice(0, 500),
            }
          : {
              type: 'user_input',
              requestId,
              questions: [
                { id: 'value', prompt: event.title ?? 'Pi input', options: event.options ?? [] },
              ],
            };
      const timer =
        event.timeout === undefined
          ? undefined
          : setTimeout(
              () => {
                if (!this.requests.delete(requestId)) return;
                port.notify('extension_ui_response', { id: event.id, cancelled: true });
                this.queue.push({ type: 'request_resolved', requestId, resolution: 'cancelled' });
              },
              Math.min(event.timeout, 2_147_483_647),
            );
      this.requests.set(requestId, { wireId: event.id, request, method: event.method, timer });
      this.queue.push({ type: 'request', request });
    }
  }

  respond(id: string, response: LocalAgentRequestResponse['response'], port: PiEventPort): boolean {
    const pending = this.requests.get(id);
    if (!pending || this.cancelled) return false;
    const request = pending.request;
    if (request.type !== response.type) return false;
    if (response.type === 'user_input') {
      if (
        response.answers.length !== 1 ||
        response.answers[0].questionId !== 'value' ||
        response.answers[0].values.length !== 1 ||
        (pending.method === 'select' &&
          request.type === 'user_input' &&
          !request.questions[0].options.includes(response.answers[0].values[0]))
      )
        return false;
    }
    port.notify('extension_ui_response', {
      id: pending.wireId,
      ...(response.type === 'permission'
        ? { confirmed: response.decision === 'approve_once' }
        : { value: response.answers[0].values[0] }),
    });
    this.requests.delete(id);
    clearTimeout(pending.timer);
    this.queue.push({ type: 'request_resolved', requestId: id, resolution: 'answered' });
    return true;
  }

  cancel(): void {
    this.cancelled = true;
    this.clearRequests();
    this.queue.push({ type: 'cancelled' });
  }

  close(): void {
    this.clearRequests();
  }

  private clearRequests(): void {
    for (const pending of this.requests.values()) clearTimeout(pending.timer);
    this.requests.clear();
  }
}
