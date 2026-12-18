// Ported from pingdotgg/t3code (MIT) at baseline 41f850fdd9ecfa85bd321955c8bf7ffa20e204c5; upstream path recorded in THIRD_PARTY_NOTICES.md.
import { randomUUID } from 'node:crypto';
import type * as schema from '@agentclientprotocol/sdk';
import type { LocalAgentRequest, LocalAgentRequestResponse } from '@memoflow/ai-contracts';
import type { NativeAgentEvent, NativeAgentItem, NativeItemKind } from '../native-events';
import { AcpToolModel, safeToolLabel } from './runtime-model';
import {
  acpElicitationRequest,
  acpElicitationResponse,
  type AcpElicitationForm,
} from './elicitation-form';

/**
 * Port of T3 `provider-acp/src/server/adapter.ts` for the stable v1 slice.
 *
 * The adapter reduces `session/update` notifications and client requests into
 * MemoFlow's public `NativeAgentEvent` stream. It keeps the same item lifecycle
 * as the legacy ACP driver (`NativeItemStream`): one text segment between tool
 * calls, stable ordinals and a single terminal event. ACP thoughts have no
 * public-summary marker, so raw thoughts are dropped rather than persisted.
 *
 * Deliberate differences from the legacy driver, asserted by the offline
 * differential tests:
 * - items carry an explicit turn identity and deterministic ids;
 * - `approve_always`/`approve_conversation` select an advertised persistent
 *   option when one exists, instead of always degrading to `allow_once`;
 * - form elicitation is surfaced as a question request; the legacy driver can
 *   only reject it because it never registered an elicitation handler.
 */

const MAX_TEXT = 200_000;
const MAX_TITLE = 500;
const MAX_SCOPE = 500;
const MAX_REQUESTS = 16;

interface PendingPermission {
  kind: 'permission';
  request: Extract<LocalAgentRequest, { type: 'permission' }>;
  options: readonly schema.PermissionOption[];
  resolve: (response: schema.RequestPermissionResponse) => void;
}

interface PendingElicitation {
  kind: 'elicitation';
  request: Extract<LocalAgentRequest, { type: 'user_input' }>;
  form: AcpElicitationForm;
  resolve: (response: schema.CreateElicitationResponse) => void;
}

interface PendingQuestion {
  kind: 'question';
  request: Extract<LocalAgentRequest, { type: 'user_input' }>;
  questionId: string;
  options: readonly schema.PermissionOption[];
  resolve: (response: schema.RequestPermissionResponse) => void;
}

type Pending = PendingPermission | PendingElicitation | PendingQuestion;

interface TextSegment {
  item: NativeAgentItem;
  text: string;
}

function permissionScope(toolCall: schema.ToolCallUpdate): string | undefined {
  const parts = [
    toolCall.kind?.trim(),
    ...(toolCall.locations ?? []).map((location) => location.path.trim()),
  ].filter((part): part is string => Boolean(part));
  return parts.length ? parts.join(' · ').slice(0, MAX_SCOPE) : undefined;
}

function permissionOperation(kind: string | null | undefined): 'edit' | 'command' | 'other' {
  return kind === 'edit' ? 'edit' : kind === 'execute' ? 'command' : 'other';
}

export class AcpTurnAdapter {
  private readonly emit: (event: NativeAgentEvent) => void;
  private readonly toolNames = new Map<string, string>();
  private readonly pending = new Map<string, Pending>();
  private tool?: AcpToolModel;
  private text?: TextSegment;
  private ordinal = 0;
  private turnId = '';
  private sessionId = '';
  private turns = 0;
  private segments = 0;
  private stopped = false;
  private settled = false;

  constructor(
    emit: (event: NativeAgentEvent) => void,
    private readonly options: {
      /** Provider-defined interaction tool calls are questions, not approvals. */
      readonly isQuestion?: (toolCallId: string) => boolean;
    } = {},
  ) {
    this.emit = emit;
  }

  beginTurn(sessionId: string) {
    this.sessionId = sessionId;
    this.turnId = `acp:${sessionId}:${this.turns++}`;
    this.ordinal = 0;
    this.segments = 0;
    this.tool = new AcpToolModel(() => this.ordinal++, this.turnId);
    this.text = undefined;
    this.toolNames.clear();
    this.stopped = false;
    this.settled = false;
  }

  get turn(): string {
    return this.turnId;
  }

  sessionUpdate(notification: schema.SessionNotification) {
    if (this.stopped || this.settled) return;
    if (notification.sessionId !== this.sessionId) return;
    const update = notification.update;
    if (update.sessionUpdate === 'agent_message_chunk') {
      if (update.content.type === 'text' && update.content.text)
        this.appendText(update.content.text);
      return;
    }
    if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
      // ACP titles can contain raw shell arguments/secrets. Persist the safe kind or a bare
      // tool identifier only; the legacy driver applies the same rule.
      const label = safeToolLabel(update.name) ?? safeToolLabel(update.title);
      if (label) this.toolNames.set(update.toolCallId, label);
      this.finishText('completed');
      if (!this.tool) return;
      for (const event of this.tool.apply({
        toolCallId: update.toolCallId,
        title: update.title,
        name: update.name,
        kind: update.kind,
        status: update.status,
      }))
        this.emit(event);
    }
    // agent_thought_chunk and every other update kind are intentionally ignored:
    // there is no public reasoning-summary marker in stable v1.
  }

  /** Ask the client; resolves only when `respond` matches the request id. */
  requestPermission(
    params: schema.RequestPermissionRequest,
  ): Promise<schema.RequestPermissionResponse> {
    if (this.stopped || this.settled || this.pending.size >= MAX_REQUESTS) {
      return Promise.resolve({ outcome: { outcome: 'cancelled' } });
    }
    if (params.sessionId !== this.sessionId) {
      return Promise.resolve({ outcome: { outcome: 'cancelled' } });
    }
    const requestId = randomUUID();
    const title = (
      params.toolCall.title ??
      this.toolNames.get(params.toolCall.toolCallId) ??
      'ACP tool approval'
    ).slice(0, MAX_TITLE);
    if (this.options.isQuestion?.(params.toolCall.toolCallId)) {
      const options = params.options;
      if (
        options.length === 0 ||
        new Set(options.map((option) => option.optionId)).size !== options.length ||
        new Set(options.map((option) => option.name)).size !== options.length
      ) {
        return Promise.resolve({ outcome: { outcome: 'cancelled' } });
      }
      const request: Extract<LocalAgentRequest, { type: 'user_input' }> = {
        type: 'user_input',
        requestId,
        questions: [
          {
            id: params.toolCall.toolCallId,
            prompt: title,
            options: options.map((option) => option.name),
          },
        ],
      };
      return new Promise((resolve) => {
        this.pending.set(requestId, {
          kind: 'question',
          request,
          questionId: params.toolCall.toolCallId,
          options,
          resolve,
        });
        this.emit({ type: 'request', request });
      });
    }
    const scope = permissionScope(params.toolCall);
    const request: Extract<LocalAgentRequest, { type: 'permission' }> = {
      type: 'permission',
      requestId,
      title,
      operation: permissionOperation(params.toolCall.kind),
      ...(scope ? { scope } : {}),
    };
    return new Promise((resolve) => {
      this.pending.set(requestId, {
        kind: 'permission',
        request,
        options: params.options,
        resolve,
      });
      this.emit({ type: 'request', request });
    });
  }

  /** Elicitation is a real questionnaire; unsupported forms are declined on the wire. */
  createElicitation(
    params: schema.CreateElicitationRequest,
  ): Promise<schema.CreateElicitationResponse> {
    if (this.stopped || this.settled || this.pending.size >= MAX_REQUESTS)
      return Promise.resolve({ action: 'cancel' });
    const outcome = acpElicitationRequest(params);
    if (outcome.type !== 'form') return Promise.resolve({ action: outcome.type });
    const requestId = randomUUID();
    const form: AcpElicitationForm = {
      ...outcome.form,
      request: { ...outcome.form.request, requestId },
    };
    return new Promise((resolve) => {
      this.pending.set(requestId, {
        kind: 'elicitation',
        request: form.request,
        form,
        resolve,
      });
      this.emit({ type: 'request', request: form.request });
    });
  }

  respond(requestId: string, response: LocalAgentRequestResponse['response']): boolean {
    const pending = this.pending.get(requestId);
    if (!pending || this.stopped || response.type !== pending.request.type) return false;
    if (pending.kind === 'question') {
      if (response.type !== 'user_input') return false;
      const answer = response.answers[0];
      if (
        response.answers.length !== 1 ||
        answer?.questionId !== pending.questionId ||
        answer.values.length !== 1
      )
        return false;
      const option = pending.options.find((entry) => entry.name === answer.values[0]);
      if (!option) return false;
      this.pending.delete(requestId);
      pending.resolve({ outcome: { outcome: 'selected', optionId: option.optionId } });
      this.emit({ type: 'request_resolved', requestId, resolution: 'answered' });
      return true;
    }
    this.pending.delete(requestId);
    if (pending.kind === 'permission') {
      const option = this.permissionOption(pending.options, response);
      pending.resolve(
        option
          ? { outcome: { outcome: 'selected', optionId: option.optionId } }
          : { outcome: { outcome: 'cancelled' } },
      );
      this.emit({
        type: 'request_resolved',
        requestId,
        resolution: option ? 'answered' : 'cancelled',
      });
      return true;
    }
    if (response.type !== 'user_input') return false;
    const answer = acpElicitationResponse(pending.form, response.answers);
    pending.resolve(answer);
    this.emit({
      type: 'request_resolved',
      requestId,
      resolution: answer.action === 'accept' ? 'answered' : 'cancelled',
    });
    return true;
  }

  private permissionOption(
    options: readonly schema.PermissionOption[],
    response: LocalAgentRequestResponse['response'],
  ): schema.PermissionOption | undefined {
    if (response.type !== 'permission') return undefined;
    if (response.decision === 'decline')
      return options.find((option) => option.kind === 'reject_once');
    if (response.decision === 'approve_once')
      return options.find((option) => option.kind === 'allow_once');
    return (
      options.find((option) => option.kind === 'allow_always') ??
      options.find((option) => option.kind === 'allow_once')
    );
  }

  private appendText(content: string) {
    if (!this.text) {
      const item: NativeAgentItem = {
        itemId: `${this.turnId}:text:${this.segments++}`,
        kind: 'assistant_text',
        phase: 'unknown',
        status: 'running',
        ordinal: this.ordinal++,
        turnId: this.turnId,
      };
      this.text = { item, text: '' };
      this.emit({ type: 'item.started', item: { ...item } });
    }
    this.text.text = (this.text.text + content).slice(0, MAX_TEXT);
    this.emit({
      type: 'item.delta',
      itemId: this.text.item.itemId,
      kind: 'assistant_text' as NativeItemKind,
      phase: 'unknown',
      ordinal: this.text.item.ordinal,
      delta: content,
      channel: 'text',
    });
  }

  private finishText(status: NativeAgentItem['status']) {
    if (!this.text) return;
    this.emit({
      type: 'item.completed',
      item: { ...this.text.item, status, text: this.text.text },
    });
    this.text = undefined;
  }

  /** End the turn exactly once; pending requests are cancelled first. */
  settle(status: 'completed' | 'cancelled') {
    if (this.settled) return;
    this.settled = true;
    for (const [requestId, pending] of this.pending) {
      if (pending.kind === 'permission' || pending.kind === 'question')
        pending.resolve({ outcome: { outcome: 'cancelled' } });
      else pending.resolve({ action: 'cancel' });
      this.emit({ type: 'request_resolved', requestId, resolution: 'cancelled' });
    }
    this.pending.clear();
    this.finishText(status);
    for (const event of this.tool?.finish(status) ?? []) this.emit(event);
    this.emit({ type: status === 'completed' ? 'completed' : 'cancelled' });
  }

  /** User cancel: no further callbacks, and the SDK request settles as cancelled. */
  cancel() {
    if (this.stopped) return;
    this.stopped = true;
    this.settle('cancelled');
  }
}
