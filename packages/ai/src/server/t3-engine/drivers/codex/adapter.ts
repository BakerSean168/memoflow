// Ported from pingdotgg/t3code (MIT) at baseline 41f850fdd9ecfa85bd321955c8bf7ffa20e204c5; upstream path recorded in THIRD_PARTY_NOTICES.md.
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { LocalAgentRequest, LocalAgentRequestResponse } from '@memoflow/ai-contracts';
import type { NativeServerRequest } from '../../native-rpc-transport';
import { LocalAgentError } from '../../../../shared/local-agent-error';
import { nativeFailure } from '../../native-failure';
import type {
  NativeAgentEvent,
  NativeAgentItem,
  NativeItemDetail,
  NativeItemKind,
  NativeItemPhase,
  NativeItemStatus,
} from '../../native-events';

/**
 * Port of T3 `apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts`
 * protocol/approval surface onto MemoFlow's normalized event boundary.
 *
 * Preserved from upstream: item kind/phase/status vocabulary, stable ordinals
 * on first sighting, reasoning summary identity
 * (turn + native item + summary index), completion-snapshot correction over
 * deltas, duplicate-delta suppression, `serverRequest/resolved` bookkeeping,
 * command/file-change approval prompts and `requestUserInput` mapping.
 *
 * Intentionally not ported: T3 orchestration DB, planning/goal/fork/rollback,
 * subagent delegation, dynamic-tool presentation and Git product branches.
 * Those have no counterpart on the MemoFlow runtime and would be a second
 * execution path.
 *
 * Capability differences are explicit: Codex advertises single-select
 * questions only (`options[].label`, no multi-select flag on the wire), and
 * persistent approvals are session-scoped exactly as upstream
 * (`acceptForSession`), never a MemoFlow business grant.
 */

const scopedSchema = z.object({ threadId: z.string(), turnId: z.string() });
const ITEM_TEXT_MAX = 200_000;
const ITEM_DETAIL_TEXT_MAX = 240;
const MAX_PENDING_REQUESTS = 16;

const TOOL_IDENTIFIER = /^[a-z][a-z0-9]*(?:[_.:-][a-z0-9]+)*$/u;

function safeToolIdentifier(name: string | undefined): string | undefined {
  return name && name.length <= 64 && TOOL_IDENTIFIER.test(name) ? name : undefined;
}

function nativeItemKind(type: string): NativeItemKind {
  switch (type) {
    case 'agentMessage':
      return 'assistant_text';
    case 'reasoning':
      return 'reasoning_summary';
    case 'webSearch':
      return 'web_search';
    case 'mcpToolCall':
    case 'dynamicToolCall':
      return 'mcp_tool';
    case 'commandExecution':
      return 'command';
    case 'fileChange':
      return 'file_change';
    default:
      return 'unknown';
  }
}

function nativeItemPhase(phase: unknown): NativeItemPhase {
  return phase === 'commentary' || phase === 'partial_answer' || phase === 'final_answer'
    ? phase
    : 'unknown';
}

function nativeItemStatus(status: unknown): NativeItemStatus {
  if (status === 'failed') return 'failed';
  if (status === 'declined' || status === 'cancelled') return 'cancelled';
  return 'completed';
}

function publicText(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  return value;
}

/** Only fields Codex explicitly marks public may become a detail; entries stay bounded. */
function nativeItemDetail(
  item: Record<string, unknown>,
  kind: NativeItemKind,
): NativeItemDetail | undefined {
  if (kind === 'web_search') {
    const action =
      item.action && typeof item.action === 'object'
        ? (item.action as Record<string, unknown>)
        : undefined;
    const results = Array.isArray(item.results) ? item.results : undefined;
    const query = publicText(item.query) ?? publicText(action?.query);
    return {
      kind: 'search',
      ...(query ? { query: query.slice(0, ITEM_DETAIL_TEXT_MAX) } : {}),
      ...(results ? { resultCount: Math.min(results.length, 1_000) } : {}),
      ...((results?.length ?? 0) > 1_000 || (query?.length ?? 0) > ITEM_DETAIL_TEXT_MAX
        ? { truncated: true }
        : {}),
    };
  }
  if (kind === 'mcp_tool')
    return { kind: 'tool', name: safeToolIdentifier(item.tool as string) ?? 'mcpToolCall' };
  // Codex's public command line is the work-log label, as in T3 Code.
  if (kind === 'command') {
    const command = publicText(item.command);
    return command
      ? {
          kind: 'command',
          command: command.slice(0, ITEM_DETAIL_TEXT_MAX),
          ...(command.length > ITEM_DETAIL_TEXT_MAX ? { truncated: true } : {}),
        }
      : { kind: 'tool', name: 'commandExecution' };
  }
  if (kind === 'file_change') {
    const changes = Array.isArray(item.changes) ? item.changes : undefined;
    return {
      kind: 'file',
      ...(changes ? { changeCount: Math.min(changes.length, 1_000) } : {}),
      ...((changes?.length ?? 0) > 1_000 ? { truncated: true } : {}),
    };
  }
  return undefined;
}

/** Transport operations the adapter needs for approval/question replies. */
export interface CodexProtocolPort {
  respond(id: string | number, value: unknown): void;
  rejectRequest(id: string | number): void;
}

export type CodexEmit = (event: NativeAgentEvent) => void;

export interface PendingCodexRequest {
  wireId: string | number;
  request: LocalAgentRequest;
  mcpElicitation?: boolean;
  answered?: boolean;
}

/** Session-scoped approvals, mirroring T3's `sessionAllowance`. */
export type CodexApprovalScope = 'command' | 'file-change';

export class CodexProtocolAdapter {
  private threadId?: string;
  private turnId?: string;
  private cancelled = false;
  private readonly requests = new Map<string, PendingCodexRequest>();
  private readonly reasoningParts = new Map<
    string,
    { turnId: string; nativeItemId: string; index: number }
  >();
  private readonly itemOrdinals = new Map<string, number>();
  private readonly itemPhases = new Map<string, NativeItemPhase>();
  private readonly itemTexts = new Map<string, string>();
  private readonly itemLastDelta = new Map<string, string>();
  private readonly sessionAllowances = new Set<CodexApprovalScope>();
  private nextOrdinal = 0;
  private ignoredEvents = 0;
  private duplicateDeltas = 0;

  constructor(private readonly port: CodexProtocolPort) {}

  /** Clear per-run state; a driver instance serves exactly one run. */
  resetRun(): void {
    this.reasoningParts.clear();
    this.itemOrdinals.clear();
    this.itemPhases.clear();
    this.itemTexts.clear();
    this.itemLastDelta.clear();
    this.requests.clear();
    this.sessionAllowances.clear();
    this.nextOrdinal = 0;
    this.ignoredEvents = 0;
    this.duplicateDeltas = 0;
    this.threadId = undefined;
    this.turnId = undefined;
    this.cancelled = false;
  }

  get isCancelled(): boolean {
    return this.cancelled;
  }

  get boundThreadId(): string | undefined {
    return this.threadId;
  }

  get boundTurnId(): string | undefined {
    return this.turnId;
  }

  bindThread(threadId: string): void {
    this.threadId = threadId;
  }

  bindTurn(turnId: string): void {
    this.turnId = turnId;
  }

  markCancelled(): void {
    this.cancelled = true;
  }

  /** Diagnostics for protocol-hardening tests; never exposed over the wire. */
  diagnostics(): { ignoredEvents: number; duplicateDeltas: number } {
    return { ignoredEvents: this.ignoredEvents, duplicateDeltas: this.duplicateDeltas };
  }

  handleNotification(method: string, params: unknown, emit: CodexEmit): void {
    if (method === 'turn/started' || method === 'turn/completed') {
      const value = z
        .object({
          threadId: z.string(),
          turn: z.object({
            id: z.string(),
            status: z.string().optional(),
            error: z.object({ message: z.string() }).nullable().optional(),
          }),
        })
        .parse(params);
      if (value.threadId !== this.threadId) return;
      if (method === 'turn/started') {
        if (this.turnId && this.turnId !== value.turn.id) return;
        this.turnId = value.turn.id;
        return;
      }
      if (this.turnId && this.turnId !== value.turn.id) return;
      for (const [key, part] of this.reasoningParts) {
        if (part.turnId !== value.turn.id) continue;
        this.completeReasoningPart(
          key,
          part.turnId,
          value.turn.status === 'completed' ? 'completed' : 'cancelled',
          emit,
        );
      }
      this.reasoningParts.clear();
      if (value.turn.status === 'completed') emit({ type: 'completed' });
      else if (value.turn.status === 'interrupted') emit({ type: 'cancelled' });
      else if (value.turn.status === 'failed' && value.turn.error?.message)
        throw nativeFailure(value.turn.error.message);
      else throw new LocalAgentError('LOCAL_AGENT_UNAVAILABLE');
      return;
    }
    if (method === 'item/agentMessage/delta') {
      const value = scopedSchema
        .extend({ delta: z.string().max(ITEM_TEXT_MAX), itemId: z.string() })
        .parse(params);
      if (value.threadId === this.threadId && (!this.turnId || value.turnId === this.turnId))
        this.emitItemDelta(value.itemId, 'text', value.delta, emit);
      return;
    }
    if (method === 'item/reasoning/summaryTextDelta') {
      // Public summary only. Identity follows CodexAdapterV2.reasoningPartKey;
      // private content streams are deliberately excluded.
      const value = scopedSchema
        .extend({
          delta: z.string().max(ITEM_TEXT_MAX),
          itemId: z.string(),
          summaryIndex: z.number().int().nonnegative().default(0),
        })
        .parse(params);
      if (value.threadId === this.threadId && (!this.turnId || value.turnId === this.turnId)) {
        const key = this.reasoningPartKey(value.turnId, value.itemId, value.summaryIndex, emit);
        this.emitItemDelta(key, 'reasoning', value.delta, emit);
      }
      return;
    }
    if (method === 'item/started' || method === 'item/completed') {
      const value = scopedSchema
        .extend({ item: z.object({ id: z.string(), type: z.string() }).passthrough() })
        .parse(params);
      if (value.threadId !== this.threadId || (this.turnId && value.turnId !== this.turnId)) return;
      const item = value.item as Record<string, unknown>;
      const type = String(item.type);
      // The native user message is MemoFlow's own persisted input; it is not an
      // assistant item and must not be re-projected.
      if (type === 'userMessage') return;
      if (type === 'reasoning') {
        if (method === 'item/completed') {
          if (Array.isArray(item.summary))
            item.summary.forEach((text, index) => {
              const key = this.reasoningPartKey(value.turnId, String(item.id), index, emit);
              if (typeof text === 'string' && text) {
                if (text.length > ITEM_TEXT_MAX)
                  throw new LocalAgentError('LOCAL_AGENT_PROTOCOL_ERROR');
                this.itemTexts.set(key, text);
              }
            });
          for (const [key, part] of this.reasoningParts) {
            if (part.turnId !== value.turnId || part.nativeItemId !== item.id) continue;
            this.completeReasoningPart(key, value.turnId, nativeItemStatus(item.status), emit);
            this.reasoningParts.delete(key);
          }
        }
        return;
      }
      const descriptor = this.describeItem(item, method, value.turnId);
      if (type !== 'agentMessage' && type !== 'reasoning')
        emit({
          type: 'activity',
          toolCallId: descriptor.itemId,
          // MCP and dynamic tool items carry a bare tool name; show it instead of the item kind.
          label: safeToolIdentifier(item.tool as string) ?? type,
          state:
            method === 'item/started'
              ? 'running'
              : item.status === 'failed'
                ? 'failed'
                : item.status === 'declined'
                  ? 'denied'
                  : 'completed',
          kind: descriptor.kind,
          phase: descriptor.phase,
          ordinal: descriptor.ordinal,
          ...(descriptor.detail ? { detail: descriptor.detail } : {}),
        });
      emit(
        method === 'item/started'
          ? { type: 'item.started', item: descriptor }
          : { type: 'item.completed', item: descriptor },
      );
      return;
    }
    if (method === 'serverRequest/resolved') {
      const value = z
        .object({ threadId: z.string(), requestId: z.union([z.string(), z.number()]) })
        .parse(params);
      if (value.threadId !== this.threadId) return;
      for (const [id, pending] of this.requests)
        if (pending.wireId === value.requestId) {
          this.requests.delete(id);
          emit({
            type: 'request_resolved',
            requestId: id,
            resolution: pending.answered ? 'answered' : 'cancelled',
          });
        }
      return;
    }
    if (method === 'mcpServer/startupStatus/updated') {
      const value = z
        .object({
          threadId: z.string(),
          name: z.string().min(1).max(200),
          status: z.string(),
        })
        .safeParse(params);
      if (
        value.success &&
        value.data.threadId === this.threadId &&
        value.data.status === 'failed'
      ) {
        const safeName = value.data.name.slice(0, 64);
        const toolCallId = `mcp-startup:${safeName}`;
        emit({
          type: 'activity',
          toolCallId,
          label: `mcp:${safeName}`,
          state: 'failed',
          kind: 'mcp_tool',
          phase: 'unknown',
          ordinal: this.ordinalFor(toolCallId),
        });
      }
      return;
    }
    if (
      method !== 'item/reasoning/summaryPartAdded' &&
      method !== 'thread/tokenUsage/updated' &&
      method !== 'thread/status/changed' &&
      method !== 'thread/started'
    ) {
      // Unknown future notifications are ignored, never reinterpreted as content.
      this.ignoredEvents++;
    }
  }

  handleRequest(wire: NativeServerRequest, emit: CodexEmit): void {
    const scopeSchema =
      wire.method === 'mcpServer/elicitation/request'
        ? z.object({ threadId: z.string(), turnId: z.string().nullish() })
        : scopedSchema;
    const scope = scopeSchema.safeParse(wire.params);
    if (
      !scope.success ||
      scope.data.threadId !== this.threadId ||
      (scope.data.turnId
        ? scope.data.turnId !== this.turnId
        : wire.method !== 'mcpServer/elicitation/request') ||
      this.requests.size >= MAX_PENDING_REQUESTS ||
      this.cancelled
    ) {
      this.port.rejectRequest(wire.id);
      return;
    }
    // Session allowance short-circuit, as upstream: an accepted command or
    // file-change decision persists only for this native session.
    if (
      wire.method === 'item/commandExecution/requestApproval' &&
      this.sessionAllowances.has('command')
    ) {
      this.port.respond(wire.id, { decision: 'acceptForSession' });
      return;
    }
    if (
      wire.method === 'item/fileChange/requestApproval' &&
      this.sessionAllowances.has('file-change')
    ) {
      this.port.respond(wire.id, { decision: 'acceptForSession' });
      return;
    }
    const requestId = randomUUID();
    let request: LocalAgentRequest;
    let mcpElicitation = false;
    if (
      wire.method === 'item/commandExecution/requestApproval' ||
      wire.method === 'item/fileChange/requestApproval'
    ) {
      const value = z
        .object({
          command: z.string().max(500).nullish(),
          reason: z.string().max(500).nullish(),
          grantRoot: z.string().max(500).nullish(),
        })
        .safeParse(wire.params);
      if (!value.success) {
        this.port.rejectRequest(wire.id);
        return;
      }
      request = {
        type: 'permission',
        operation: wire.method === 'item/fileChange/requestApproval' ? 'edit' : 'command',
        requestId,
        title:
          value.data.command ??
          value.data.reason ??
          value.data.grantRoot ??
          'Allow this native Agent operation once?',
        ...(value.data.command && value.data.reason ? { reason: value.data.reason } : {}),
        ...(value.data.grantRoot ? { scope: value.data.grantRoot } : {}),
      };
    } else if (wire.method === 'mcpServer/elicitation/request') {
      const value = z
        .object({
          serverName: z.string().max(200),
          mode: z.enum(['form', 'url']).nullish(),
          message: z.string().max(4000).nullish(),
          requestedSchema: z
            .object({
              required: z.array(z.string()).nullish(),
            })
            .nullish(),
          _meta: z
            .object({
              tool_name: z.string().max(200).nullish(),
            })
            .nullish(),
        })
        .safeParse(wire.params);
      if (!value.success) {
        this.port.rejectRequest(wire.id);
        return;
      }
      const mode = value.data.mode ?? 'form';
      if (mode !== 'form' || (value.data.requestedSchema?.required?.length ?? 0) > 0) {
        // URL prompts and multi-field forms cannot be answered via approval cards; cancel without poisoning thread denial state.
        this.port.respond(wire.id, { action: 'cancel' });
        return;
      }
      mcpElicitation = true;
      const toolName = value.data._meta?.tool_name;
      const scope = toolName
        ? `mcp:${value.data.serverName}:${toolName}`
        : `mcp:${value.data.serverName}`;
      request = {
        type: 'permission',
        operation: 'other',
        requestId,
        title: value.data.message?.trim() || `${value.data.serverName} · ${toolName ?? 'MCP tool'}`,
        scope,
      };
    } else if (wire.method === 'item/tool/requestUserInput') {
      const value = z
        .object({
          questions: z
            .array(
              z.object({
                id: z.string(),
                question: z.string().max(4000),
                options: z
                  .array(z.object({ label: z.string().max(1000) }))
                  .nullable()
                  .optional(),
              }),
            )
            .min(1)
            .max(10),
        })
        .safeParse(wire.params);
      if (!value.success) {
        this.port.rejectRequest(wire.id);
        return;
      }
      request = {
        type: 'user_input',
        requestId,
        questions: value.data.questions.map((question) => ({
          id: question.id,
          prompt: question.question,
          options: question.options?.map((option) => option.label) ?? [],
        })),
      };
    } else {
      this.port.rejectRequest(wire.id);
      return;
    }
    this.requests.set(requestId, {
      wireId: wire.id,
      request,
      ...(mcpElicitation ? { mcpElicitation: true } : {}),
    });
    emit({ type: 'request', request });
  }

  respond(requestId: string, response: LocalAgentRequestResponse['response']): boolean {
    const pending = this.requests.get(requestId);
    if (!pending || pending.answered || this.cancelled) return false;
    const request = pending.request;
    if (request.type !== response.type) return false;
    if (request.type === 'permission') {
      if (response.type !== 'permission') return false;
      const accept = response.decision !== 'decline';
      const persistent =
        response.decision === 'approve_conversation' || response.decision === 'approve_always';
      if (pending.mcpElicitation) {
        const persist =
          response.decision === 'approve_always'
            ? 'always'
            : response.decision === 'approve_conversation'
              ? 'session'
              : undefined;
        this.port.respond(
          pending.wireId,
          accept
            ? {
                action: 'accept',
                content: {},
                ...(persist ? { _meta: { persist } } : {}),
              }
            : { action: 'decline' },
        );
      } else {
        this.port.respond(pending.wireId, {
          decision: persistent ? 'acceptForSession' : accept ? 'accept' : 'decline',
        });
        if (accept && persistent)
          this.sessionAllowances.add(request.operation === 'edit' ? 'file-change' : 'command');
      }
    } else {
      if (response.type !== 'user_input') return false;
      if (
        response.answers.length !== request.questions.length ||
        new Set(response.answers.map((answer) => answer.questionId)).size !==
          response.answers.length ||
        response.answers.some(
          (answer) => !request.questions.some((question) => question.id === answer.questionId),
        )
      )
        return false;
      this.port.respond(pending.wireId, {
        answers: Object.fromEntries(
          response.answers.map((answer) => [answer.questionId, { answers: answer.values }]),
        ),
      });
    }
    pending.answered = true;
    return true;
  }

  private reasoningPartKey(
    turnId: string,
    nativeItemId: string,
    index: number,
    emit: CodexEmit,
  ): string {
    const key = JSON.stringify([turnId, nativeItemId, 'summary', index]);
    if (!this.reasoningParts.has(key)) {
      emit({
        type: 'item.started',
        item: {
          itemId: key,
          turnId,
          kind: 'reasoning_summary',
          phase: 'unknown',
          status: 'running',
          ordinal: this.ordinalFor(key),
        },
      });
    }
    this.reasoningParts.set(key, { turnId, nativeItemId, index });
    return key;
  }

  private completeReasoningPart(
    itemId: string,
    turnId: string,
    status: NativeItemStatus,
    emit: CodexEmit,
  ) {
    const text = this.itemTexts.get(itemId);
    if (!text) return;
    emit({
      type: 'item.completed',
      item: {
        itemId,
        turnId,
        kind: 'reasoning_summary',
        phase: 'unknown',
        status,
        ordinal: this.ordinalFor(itemId),
        text,
      },
    });
  }

  /** Stable per-run order: first sighting of an item wins, later frames reuse it. */
  private ordinalFor(itemId: string): number {
    const existing = this.itemOrdinals.get(itemId);
    if (existing !== undefined) return existing;
    const ordinal = this.nextOrdinal++;
    this.itemOrdinals.set(itemId, ordinal);
    return ordinal;
  }

  private emitItemDelta(
    itemId: string,
    channel: 'text' | 'reasoning',
    delta: string,
    emit: CodexEmit,
  ) {
    if (!delta) return;
    const dedupeKey = `${channel}:${itemId}`;
    // A provider may repeat a delta frame; the runtime must not double text.
    if (channel !== 'reasoning' && this.itemLastDelta.get(dedupeKey) === delta) {
      this.duplicateDeltas++;
      return;
    }
    this.itemLastDelta.set(dedupeKey, delta);
    const next = (this.itemTexts.get(itemId) ?? '') + delta;
    if (next.length > ITEM_TEXT_MAX) throw new LocalAgentError('LOCAL_AGENT_PROTOCOL_ERROR');
    this.itemTexts.set(itemId, next);
    const kind: NativeItemKind = channel === 'reasoning' ? 'reasoning_summary' : 'assistant_text';
    emit({
      type: 'item.delta',
      itemId,
      kind,
      phase: this.itemPhases.get(itemId) ?? 'unknown',
      ordinal: this.ordinalFor(itemId),
      delta,
      channel,
    });
  }

  private describeItem(
    item: Record<string, unknown>,
    method: 'item/started' | 'item/completed',
    turnId: string,
  ): NativeAgentItem {
    const itemId = String(item.id);
    const kind = nativeItemKind(String(item.type));
    const phase = nativeItemPhase(item.phase);
    this.itemPhases.set(itemId, phase);
    let text: string | undefined;
    if (method === 'item/completed') {
      if (kind === 'assistant_text' && typeof item.text === 'string') text = item.text;
      else if (kind === 'reasoning_summary')
        text = Array.isArray(item.summary)
          ? item.summary.filter((part): part is string => typeof part === 'string').join('\n\n')
          : this.itemTexts.get(itemId);
      if (text !== undefined) {
        if (text.length > ITEM_TEXT_MAX) throw new LocalAgentError('LOCAL_AGENT_PROTOCOL_ERROR');
        this.itemTexts.set(itemId, text);
      }
    }
    const detail = nativeItemDetail(item, kind);
    return {
      itemId,
      kind,
      phase,
      status: method === 'item/started' ? 'running' : nativeItemStatus(item.status),
      ordinal: this.ordinalFor(itemId),
      turnId,
      ...(detail ? { detail } : {}),
      ...(text !== undefined ? { text } : {}),
    };
  }
}
