import type { NativeAgentAttachment } from './native-attachments';
import type { NativeAgentAdditionalContext } from './native-context';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type {
  AIChatPermissionMode,
  LocalAgentConnection,
  LocalAgentRequest,
  LocalAgentRequestResponse,
  LocalAgentStatus,
  LocalAgentModel,
  LocalAgentModelOptions,
  LocalAgentAccountSummary,
} from '@memoflow/ai-contracts';
import {
  LocalAgentModelOptionValueSchema,
  LocalAgentAccountSummarySchema,
} from '@memoflow/ai-contracts';
import {
  NativeRpcTransport,
  type NativeProcessOptions,
  type NativeServerRequest,
} from './native-rpc-transport';
import { LocalAgentError } from '../../shared/local-agent-error';
import { nativeIdentity, nativeModelVisibilityContext } from './native-identity';
import { nativeFailure } from './native-failure';

// Based on T3 CodexAdapterV2's policy/reviewer/sandbox triple. MemoFlow has no
// auto_review reviewer; unsupported auto falls back to approval-required.
const CODEX_RUNTIME_POLICY = {
  'approval-required': {
    approvalPolicy: 'on-request',
    approvalsReviewer: 'user',
    sandbox: 'read-only',
    sandboxType: 'readOnly',
  },
  'auto-accept-edits': {
    approvalPolicy: 'on-request',
    approvalsReviewer: 'user',
    sandbox: 'workspace-write',
    sandboxType: 'workspaceWrite',
  },
  'full-access': {
    approvalPolicy: 'never',
    approvalsReviewer: 'user',
    sandbox: 'danger-full-access',
    sandboxType: 'dangerFullAccess',
  },
} as const;

/**
 * Native item identity. Codex app-server frames carry enough information to
 * preserve item order and phase; these types are internal to the native layer
 * and are projected onto the public `AssistantRuntimeItemView` by the runtime.
 */
export type NativeItemKind =
  | 'assistant_text'
  | 'reasoning_summary'
  | 'web_search'
  | 'mcp_tool'
  | 'command'
  | 'file_change'
  | 'tool'
  | 'unknown';
export type NativeItemPhase = 'commentary' | 'partial_answer' | 'final_answer' | 'unknown';
export type NativeItemStatus = 'running' | 'completed' | 'failed' | 'cancelled';
/** Bounded, sanitized detail; never provider arguments or result bodies. */
export type NativeItemDetail =
  | { kind: 'search'; query?: string; resultCount: number; truncated?: boolean }
  | { kind: 'tool'; name: string; truncated?: boolean }
  | { kind: 'command'; command: string }
  | { kind: 'file'; changeCount?: number; truncated?: boolean };
export interface NativeAgentItem {
  itemId: string;
  kind: NativeItemKind;
  phase: NativeItemPhase;
  status: NativeItemStatus;
  ordinal: number;
  turnId?: string;
  detail?: NativeItemDetail;
  /** Authoritative text at completion (agent message text or public reasoning summary). */
  text?: string;
}
export type NativeAgentEvent =
  | { type: 'session'; nativeSessionId: string; accountFingerprint: string }
  /** Legacy anonymous delta, still emitted by Claude/Pi/ACP drivers. */
  | { type: 'delta'; content: string }
  | { type: 'item.started'; item: NativeAgentItem }
  | {
      type: 'item.delta';
      itemId: string;
      kind: NativeItemKind;
      phase: NativeItemPhase;
      ordinal: number;
      delta: string;
      /** Distinguishes public reasoning summaries from reply text. */
      channel: 'text' | 'reasoning';
    }
  | { type: 'item.completed'; item: NativeAgentItem }
  | {
      type: 'activity';
      toolCallId: string;
      label: string;
      state: 'running' | 'completed' | 'failed' | 'denied';
      kind?: NativeItemKind;
      phase?: NativeItemPhase;
      ordinal?: number;
      detail?: NativeItemDetail;
    }
  | { type: 'request'; request: LocalAgentRequest }
  | {
      type: 'request_resolved';
      requestId: string;
      resolution: 'answered' | 'cancelled';
    }
  | { type: 'completed' }
  | { type: 'cancelled' };
export interface NativeAgentRunInput {
  runtimeMode?: AIChatPermissionMode;
  nativeSessionId?: string | null;
  accountFingerprint?: string | null;
  modelId: string;
  modelOptions?: LocalAgentModelOptions;
  content: string;
  /** Keyed provider context; Codex keeps it out of the user message and history. */
  additionalContext?: NativeAgentAdditionalContext;
  attachments?: readonly NativeAgentAttachment[];
  mcp?: { url: string; token: string; toolNames?: readonly string[] };
  signal?: AbortSignal;
}
type NativeResponse = LocalAgentRequestResponse['response'];
const accountSchema = z.object({
  account: z
    .object({ type: z.string(), email: z.string().nullish(), planType: z.string().nullish() })
    .nullable(),
  requiresOpenaiAuth: z.boolean(),
});
/** Handshake metadata is untrusted; expose only a recognized Codex CLI version. */
function codexVersion(handshake: unknown): string | undefined {
  const parsed = z.object({ userAgent: z.string().max(240).optional() }).safeParse(handshake);
  if (!parsed.success) return undefined;
  return parsed.data.userAgent?.match(
    /\bcodex(?:[-_](?:cli|app[-_]?server))?[\/ ]v?(\d+\.\d+\.\d+(?:[-+][a-z0-9.-]+)?)/iu,
  )?.[1];
}
const optionValue = LocalAgentModelOptionValueSchema;
const catalogSchema = z.object({
  data: z
    .array(
      z.object({
        id: z.string(),
        model: z.string(),
        displayName: z.string(),
        supportedReasoningEfforts: z
          .array(z.object({ reasoningEffort: z.string() }))
          .max(20)
          .optional(),
        defaultReasoningEffort: z.string().optional(),
        serviceTiers: z
          .array(z.object({ id: z.string(), name: z.string() }))
          .max(20)
          .optional(),
        additionalSpeedTiers: z.array(z.string()).max(20).optional(),
        defaultServiceTier: z.string().nullable().optional(),
      }),
    )
    .max(200),
  nextCursor: z.string().nullable().optional(),
});
function validOption(value: string): boolean {
  return optionValue.safeParse(value).success;
}
const threadSchema = z.object({ thread: z.object({ id: z.string().min(1) }) });
const turnSchema = z.object({ turn: z.object({ id: z.string().min(1) }) });
const scopedSchema = z.object({ threadId: z.string(), turnId: z.string() });

/** Native Codex execution only. MemoFlow does not reconstruct or rerun native tool calls. */
const TOOL_IDENTIFIER = /^[a-z][a-z0-9]*(?:[_.:-][a-z0-9]+)*$/u;

function safeToolIdentifier(name: string | undefined): string | undefined {
  return name && name.length <= 64 && TOOL_IDENTIFIER.test(name) ? name : undefined;
}

const ITEM_TEXT_MAX = 200_000;
const ITEM_DETAIL_TEXT_MAX = 240;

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

function boundedText(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  return value.length > ITEM_DETAIL_TEXT_MAX ? value.slice(0, ITEM_DETAIL_TEXT_MAX) : value;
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
    const results = Array.isArray(item.results) ? item.results : [];
    const query = boundedText(item.query) ?? boundedText(action?.query);
    return {
      kind: 'search',
      ...(query ? { query } : {}),
      resultCount: Math.min(results.length, 1_000),
      ...(results.length > 1_000 ? { truncated: true } : {}),
    };
  }
  if (kind === 'mcp_tool')
    return { kind: 'tool', name: safeToolIdentifier(item.tool as string) ?? 'mcpToolCall' };
  // Codex's public command line is the work-log label, as in T3 Code.
  if (kind === 'command') {
    const command = boundedText(item.command);
    return command ? { kind: 'command', command } : { kind: 'tool', name: 'commandExecution' };
  }
  if (kind === 'file_change') {
    const changes = Array.isArray(item.changes) ? item.changes : undefined;
    return {
      kind: 'file',
      ...(changes ? { changeCount: Math.min(changes.length, 1_000) } : {}),
    };
  }
  return undefined;
}

export class CodexDriver {
  private transport?: NativeRpcTransport;
  private version?: string;
  private account?: LocalAgentAccountSummary;
  private threadId?: string;
  private turnId?: string;
  private cancelled = false;
  private cancelTimer?: ReturnType<typeof setTimeout>;
  private readonly requests = new Map<
    string,
    { wireId: string | number; request: LocalAgentRequest; answered?: boolean }
  >();
  private readonly reasoningParts = new Map<
    string,
    { turnId: string; nativeItemId: string; index: number }
  >();
  private readonly itemOrdinals = new Map<string, number>();
  private readonly itemPhases = new Map<string, NativeItemPhase>();
  private readonly itemTexts = new Map<string, string>();
  private readonly itemLastDelta = new Map<string, string>();
  private nextOrdinal = 0;
  private ignoredEvents = 0;
  private duplicateDeltas = 0;

  constructor(
    private readonly connection: LocalAgentConnection,
    private readonly cwd: string,
    private readonly makeTransport = (options: NativeProcessOptions) =>
      new NativeRpcTransport(options),
  ) {}

  private async connect() {
    const transport = this.makeTransport({
      executable: this.connection.executablePath,
      args: ['app-server', '--listen', 'stdio://'],
      cwd: this.cwd,
      env: {
        ...process.env,
        ...(this.connection.homePath ? { CODEX_HOME: this.connection.homePath } : {}),
      },
    });
    this.transport = transport;
    this.account = undefined;
    this.version = codexVersion(
      await transport.request('initialize', {
        clientInfo: { name: 'memoflow', title: 'MemoFlow', version: '1' },
        capabilities: { experimentalApi: true },
      }),
    );
    transport.notify('initialized');
    const account = accountSchema.parse(
      await transport.request('account/read', { refreshToken: false }),
    );
    if (account.requiresOpenaiAuth && !account.account)
      throw new LocalAgentError('LOCAL_AGENT_LOGIN_REQUIRED');
    if (account.account) {
      const { type, email, planType } = account.account;
      const safeType: LocalAgentAccountSummary['type'] =
        type === 'chatgpt' ? 'chatgpt' : type === 'apiKey' ? 'api_key' : 'other';
      const summary: LocalAgentAccountSummary = { type: safeType };
      const verifiedEmail = LocalAgentAccountSummarySchema.shape.email.safeParse(email);
      if (verifiedEmail.success && verifiedEmail.data) summary.email = verifiedEmail.data;
      const verifiedPlan = LocalAgentAccountSummarySchema.shape.planType.safeParse(
        planType?.toLowerCase(),
      );
      if (safeType === 'chatgpt' && verifiedPlan.success && verifiedPlan.data)
        summary.planType = verifiedPlan.data;
      this.account = summary;
    }
    // Display-only plan metadata must not change an existing session identity fingerprint.
    return nativeIdentity(
      'codex',
      this.connection.homePath,
      account.account
        ? {
            type: account.account.type,
            ...(account.account.email ? { email: account.account.email } : {}),
          }
        : null,
    );
  }

  async probe(): Promise<LocalAgentStatus> {
    try {
      const fingerprint = await this.connect();
      const models: LocalAgentModel[] = [];
      let cursor: string | undefined;
      const cursors = new Set<string>();
      do {
        const result = catalogSchema.parse(
          await this.transport!.request('model/list', {
            limit: 100,
            includeHidden: false,
            ...(cursor ? { cursor } : {}),
          }),
        );
        models.push(
          ...result.data.map((model) => {
            const reasoningEfforts = [
              ...new Set(
                (model.supportedReasoningEfforts ?? [])
                  .map((option) => option.reasoningEffort)
                  .filter(validOption),
              ),
            ];
            const serviceTiers = (
              model.serviceTiers ??
              (model.additionalSpeedTiers ?? []).map((id) => ({ id, name: id }))
            ).filter((tier) => validOption(tier.id) && tier.name.length <= 100);
            return {
              id: model.model,
              name: model.displayName,
              ...(reasoningEfforts.length ? { reasoningEfforts } : {}),
              ...(model.defaultReasoningEffort &&
              reasoningEfforts.includes(model.defaultReasoningEffort)
                ? { defaultReasoningEffort: model.defaultReasoningEffort }
                : {}),
              ...(serviceTiers.length ? { serviceTiers } : {}),
              ...(model.defaultServiceTier &&
              serviceTiers.some((tier) => tier.id === model.defaultServiceTier)
                ? { defaultServiceTier: model.defaultServiceTier }
                : {}),
            };
          }),
        );
        cursor = result.nextCursor ?? undefined;
        if (models.length > 2000 || (cursor && cursors.has(cursor)))
          throw new LocalAgentError('LOCAL_AGENT_PROTOCOL_ERROR');
        if (cursor) cursors.add(cursor);
      } while (cursor);
      return {
        status: 'ready',
        models,
        ...(this.account?.type === 'chatgpt' && this.account.email
          ? { modelVisibilityContext: nativeModelVisibilityContext(this.connection, fingerprint) }
          : {}),
        ...(this.version ? { version: this.version } : {}),
        ...(this.account ? { account: this.account } : {}),
      };
    } catch (error) {
      const code = error instanceof LocalAgentError ? error.code : 'LOCAL_AGENT_PROTOCOL_ERROR';
      return {
        status:
          code === 'LOCAL_AGENT_NOT_INSTALLED'
            ? 'not_installed'
            : code === 'LOCAL_AGENT_LOGIN_REQUIRED'
              ? 'login_required'
              : 'unavailable',
        message: new LocalAgentError(code).message,
      };
    } finally {
      await this.close();
    }
  }

  async *run(input: NativeAgentRunInput): AsyncGenerator<NativeAgentEvent> {
    this.reasoningParts.clear();
    this.itemOrdinals.clear();
    this.itemPhases.clear();
    this.itemTexts.clear();
    this.itemLastDelta.clear();
    this.nextOrdinal = 0;
    this.ignoredEvents = 0;
    this.duplicateDeltas = 0;
    const events: NativeAgentEvent[] = [];
    let wake: (() => void) | undefined;
    let failure: LocalAgentError | undefined;
    let terminal = false;
    const fail = (error: LocalAgentError) => {
      failure ??= error;
      wake?.();
    };
    const emit = (event: NativeAgentEvent) => {
      if (terminal || failure) return;
      if (events.length >= 256) {
        fail(new LocalAgentError('LOCAL_AGENT_PROTOCOL_ERROR'));
        return;
      }
      if (event.type === 'completed' || event.type === 'cancelled') terminal = true;
      events.push(event);
      wake?.();
    };
    const abort = () => this.cancel();
    input.signal?.addEventListener('abort', abort, { once: true });
    try {
      if (input.signal?.aborted) {
        yield { type: 'cancelled' };
        return;
      }
      const accountFingerprint = await this.connect();
      if (input.accountFingerprint && input.accountFingerprint !== accountFingerprint)
        throw new LocalAgentError('LOCAL_AGENT_SESSION_UNAVAILABLE');
      const transport = this.transport!;
      transport.onFailure = fail;
      const config = input.mcp
        ? {
            mcp_servers: {
              memoflow: {
                url: input.mcp.url,
                http_headers: { Authorization: `Bearer ${input.mcp.token}` },
              },
            },
          }
        : {};
      // on-request plus MemoFlow's relay handles approvals; edits are accepted only in edits mode.
      const policy =
        CODEX_RUNTIME_POLICY[
          input.runtimeMode === 'auto'
            ? 'approval-required'
            : (input.runtimeMode ?? 'approval-required')
        ];
      const response = threadSchema.parse(
        await transport.request(input.nativeSessionId ? 'thread/resume' : 'thread/start', {
          ...(input.nativeSessionId ? { threadId: input.nativeSessionId } : {}),
          model: input.modelId,
          cwd: this.cwd,
          config,
          approvalPolicy: policy.approvalPolicy,
          approvalsReviewer: policy.approvalsReviewer,
          sandbox: policy.sandbox,
        }),
      );
      if (input.nativeSessionId && input.nativeSessionId !== response.thread.id)
        throw new LocalAgentError('LOCAL_AGENT_SESSION_UNAVAILABLE');
      this.threadId = response.thread.id;
      yield { type: 'session', nativeSessionId: this.threadId, accountFingerprint };
      if (this.cancelled) {
        yield { type: 'cancelled' };
        return;
      }
      transport.onRequest = (request) => this.handleRequest(request, emit);
      transport.onNotification = (method, params) => {
        try {
          this.notification(method, params, emit);
        } catch (error) {
          fail(
            error instanceof LocalAgentError
              ? error
              : new LocalAgentError('LOCAL_AGENT_PROTOCOL_ERROR'),
          );
        }
      };
      const turn = turnSchema.parse(
        await transport.request('turn/start', {
          threadId: this.threadId,
          approvalPolicy: policy.approvalPolicy,
          approvalsReviewer: policy.approvalsReviewer,
          sandboxPolicy:
            policy.sandboxType === 'workspaceWrite'
              ? { type: policy.sandboxType, writableRoots: [this.cwd], networkAccess: false }
              : { type: policy.sandboxType },
          model: input.modelId,
          ...(input.modelOptions?.reasoningEffort
            ? { effort: input.modelOptions.reasoningEffort }
            : {}),
          ...(input.modelOptions?.serviceTier
            ? { serviceTierForTurn: input.modelOptions.serviceTier }
            : {}),
          input: [
            { type: 'text', text: input.content },
            ...(input.attachments ?? [])
              .filter((attachment) => attachment.image)
              .map((attachment) => ({ type: 'localImage', path: attachment.path })),
          ],
          ...(input.additionalContext ? { additionalContext: input.additionalContext } : {}),
        }),
      );
      if (this.turnId && turn.turn.id !== this.turnId)
        throw new LocalAgentError('LOCAL_AGENT_PROTOCOL_ERROR');
      this.turnId = turn.turn.id;
      while (true) {
        if (failure) throw failure;
        const event = events.shift();
        if (event) {
          yield event;
          if (event.type === 'completed' || event.type === 'cancelled') return;
        } else
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
      }
    } catch (error) {
      if (this.cancelled || input.signal?.aborted) yield { type: 'cancelled' };
      else
        throw error instanceof LocalAgentError
          ? error
          : new LocalAgentError('LOCAL_AGENT_PROTOCOL_ERROR');
    } finally {
      input.signal?.removeEventListener('abort', abort);
      this.requests.clear();
      if (this.transport) {
        this.transport.onFailure = undefined;
        this.transport.onNotification = undefined;
        this.transport.onRequest = undefined;
      }
      await this.close();
    }
  }

  private notification(method: string, params: unknown, emit: (event: NativeAgentEvent) => void) {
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
    } else if (method === 'item/agentMessage/delta') {
      const value = scopedSchema
        .extend({ delta: z.string().max(ITEM_TEXT_MAX), itemId: z.string() })
        .parse(params);
      if (value.threadId === this.threadId && (!this.turnId || value.turnId === this.turnId))
        this.emitItemDelta(value.itemId, 'text', value.delta, emit);
    } else if (method === 'item/reasoning/summaryTextDelta') {
      // Public summary only. Identity follows CodexAdapterV2.reasoningPartKey
      // (T3 Code 59c38681); private content streams are deliberately excluded.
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
    } else if (method === 'item/started' || method === 'item/completed') {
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
    } else if (method === 'serverRequest/resolved') {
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
    } else if (
      method !== 'item/reasoning/summaryPartAdded' &&
      method !== 'thread/tokenUsage/updated' &&
      method !== 'thread/status/changed' &&
      method !== 'thread/started'
    ) {
      // Unknown future notifications are ignored, never reinterpreted as content.
      this.ignoredEvents++;
    }
  }

  private reasoningPartKey(
    turnId: string,
    nativeItemId: string,
    index: number,
    emit: (event: NativeAgentEvent) => void,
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
    emit: (event: NativeAgentEvent) => void,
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
    emit: (event: NativeAgentEvent) => void,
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

  /** Diagnostics for protocol-hardening tests; never exposed over the wire. */
  diagnostics(): { ignoredEvents: number; duplicateDeltas: number } {
    return { ignoredEvents: this.ignoredEvents, duplicateDeltas: this.duplicateDeltas };
  }

  private handleRequest(wire: NativeServerRequest, emit: (event: NativeAgentEvent) => void) {
    const scope = scopedSchema.safeParse(wire.params);
    if (
      !scope.success ||
      scope.data.threadId !== this.threadId ||
      scope.data.turnId !== this.turnId ||
      this.requests.size >= 16 ||
      this.cancelled
    ) {
      this.transport?.rejectRequest(wire.id);
      return;
    }
    const requestId = randomUUID();
    let request: LocalAgentRequest;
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
        this.transport?.rejectRequest(wire.id);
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
        this.transport?.rejectRequest(wire.id);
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
      this.transport?.rejectRequest(wire.id);
      return;
    }
    this.requests.set(requestId, { wireId: wire.id, request });
    emit({ type: 'request', request });
  }

  respond(requestId: string, response: NativeResponse): boolean {
    const pending = this.requests.get(requestId);
    if (!pending || pending.answered || pending.request.type !== response.type || this.cancelled)
      return false;
    if (response.type === 'permission')
      this.transport?.respond(pending.wireId, {
        decision: response.decision === 'approve_once' ? 'accept' : 'decline',
      });
    else {
      if (
        pending.request.type !== 'user_input' ||
        response.answers.length !== pending.request.questions.length ||
        new Set(response.answers.map((answer) => answer.questionId)).size !==
          response.answers.length ||
        response.answers.some(
          (answer) =>
            pending.request.type !== 'user_input' ||
            !pending.request.questions.some((question) => question.id === answer.questionId),
        )
      )
        return false;
      this.transport?.respond(pending.wireId, {
        answers: Object.fromEntries(
          response.answers.map((answer) => [answer.questionId, { answers: answer.values }]),
        ),
      });
    }
    pending.answered = true;
    return true;
  }
  cancel(): void {
    this.cancelled = true;
    if (this.threadId && this.turnId) {
      void this.transport
        ?.request('turn/interrupt', { threadId: this.threadId, turnId: this.turnId })
        .catch(() => undefined);
      this.cancelTimer ??= setTimeout(() => {
        void this.close();
      }, 1000);
    } else void this.close();
  }
  async close(): Promise<void> {
    if (this.cancelTimer) clearTimeout(this.cancelTimer);
    await this.transport?.close();
  }
}
