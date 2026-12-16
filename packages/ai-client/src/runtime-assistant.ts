import {
  type AssistantRuntimeKind,
  AssistantAttentionListRequestSchema,
  AssistantAttentionListResponseSchema,
  AssistantAttentionAckRequestSchema,
  AssistantAttentionAckResponseSchema,
  type AssistantAttentionView,
  AssistantRuntimeApprovalCommandSchema,
  AssistantRuntimeApprovalResultSchema,
  AssistantRuntimeToolAnswerCommandSchema,
  AssistantRuntimeToolAnswerResultSchema,
  AssistantRuntimeAskUserSuspensionsSchema,
  type AssistantRuntimeToolAnswerCommand,
  type AssistantRuntimeApprovalCommand,
  AssistantRuntimeCancelResultSchema,
  AssistantRuntimeClientCommandSchema,
  AssistantRuntimeConversationDeleteResultSchema,
  AssistantRuntimeEventSchema,
  AssistantRuntimeHistoryClientRequestSchema,
  AssistantRuntimeHistoryReadRequestSchema,
  AssistantRuntimeHistoryViewSchema,
  type AssistantRuntimeClientCommand,
  type AssistantRuntimeEvent,
  type AssistantRuntimeHistoryView,
} from '@memoflow/ai-contracts';
import { AIChannels, AIStreamChannels } from '@memoflow/desktop-contracts';
import { unwrapOrThrowError } from '@memoflow/transport-contracts/result';
import type { IResultHttpClient } from '@memoflow/http-client';
import type { IResultIpcClient } from '@memoflow/ipc-client';
import {
  createResultClientError,
  createResultClientErrorFromResponse,
} from './infrastructure-client/adapters/result-client-error';
import { createStreamId } from './shared/create-stream-id';
import { isAbortLikeError } from './shared/is-abort-like-error';
import { lastArg } from './shared/last-arg';
import { parseSSE } from './shared/parse-sse';

export type AssistantRuntimeMessageCommand = Extract<
  AssistantRuntimeClientCommand,
  { type: 'message' }
>;

export interface AssistantRuntimeHandlers {
  onEvent?: (event: AssistantRuntimeEvent) => void;
}

/** Thin client-side vNext seam; no BYOA private type crosses this interface. */
export interface AssistantRuntimeClient {
  listAttention(
    conversationIds: string[],
    runtimeKind?: AssistantRuntimeKind,
  ): Promise<AssistantAttentionView[]>;
  acknowledgeAttention(
    conversationId: string,
    revision: number,
    runtimeKind?: AssistantRuntimeKind,
  ): Promise<boolean>;
  listMessages(
    conversationId: string,
    runtimeKind?: AssistantRuntimeKind,
    beforeCreatedAt?: number,
  ): Promise<AssistantRuntimeHistoryView>;
  deleteConversation(conversationId: string, runtimeKind?: AssistantRuntimeKind): Promise<boolean>;
  streamMessage(
    command: AssistantRuntimeMessageCommand,
    handlers: AssistantRuntimeHandlers,
    signal?: AbortSignal,
  ): Promise<void>;
  cancelRun(runId: string, runtimeKind?: AssistantRuntimeKind): Promise<boolean>;
  answerToolSuspension(
    command: AssistantRuntimeToolAnswerCommand,
    handlers?: AssistantRuntimeHandlers,
    signal?: AbortSignal,
  ): Promise<boolean>;
  listAskUserSuspensions(
    conversationId: string,
    runtimeKind?: AssistantRuntimeKind,
  ): Promise<readonly import('@memoflow/ai-contracts').AssistantRuntimeAskUserSuspension[]>;
  decideToolApproval(command: AssistantRuntimeApprovalCommand): Promise<boolean>;
}

const TERMINAL_TYPES = new Set<AssistantRuntimeEvent['type']>([
  'assistant.run.completed',
  'assistant.run.failed',
  'assistant.run.cancelled',
  'assistant.ask_user.required',
]);

function validateMessageCommand(
  command: AssistantRuntimeMessageCommand,
): AssistantRuntimeMessageCommand {
  const parsed = AssistantRuntimeClientCommandSchema.safeParse(command);
  if (!parsed.success || parsed.data.type !== 'message') {
    throw createResultClientError('Invalid AI runtime message command', 'VALIDATION_ERROR');
  }
  return parsed.data;
}

function runtimeProtocolError(message: string) {
  return createResultClientError(message, 'AI_RUNTIME_PROTOCOL_ERROR');
}

function parseJson(data: string, kind: string): unknown {
  try {
    return JSON.parse(data);
  } catch {
    throw runtimeProtocolError(`AI runtime ${kind} frame is not valid JSON`);
  }
}

function parseTransportError(payload: unknown) {
  if (!payload || typeof payload !== 'object') {
    return runtimeProtocolError('AI runtime transport error frame is malformed');
  }
  const code = (payload as { code?: unknown }).code;
  const message = (payload as { message?: unknown }).message;
  if (typeof code !== 'string' || typeof message !== 'string') {
    return runtimeProtocolError('AI runtime transport error frame is malformed');
  }
  return createResultClientError(message, code);
}

export class AssistantRuntimeHttpClient implements AssistantRuntimeClient {
  private readonly historyUrl = '/ai/runtime/assistant/history';
  private readonly deleteUrl = '/ai/runtime/assistant/delete';
  private readonly streamUrl = '/ai/runtime/assistant/sse';
  private readonly cancelUrl = '/ai/runtime/assistant/cancel';
  private readonly attentionListUrl = '/ai/runtime/assistant/attention/list';
  private readonly attentionAckUrl = '/ai/runtime/assistant/attention/ack';

  constructor(private readonly httpClient: IResultHttpClient) {}

  async listAskUserSuspensions(conversationId: string) {
    const request = AssistantRuntimeHistoryClientRequestSchema.parse({
      conversationId,
    });
    const result = await this.httpClient.post<unknown>(
      '/ai/runtime/assistant/ask-user/pending',
      request,
    );
    const parsed = AssistantRuntimeAskUserSuspensionsSchema.safeParse(unwrapOrThrowError(result));
    if (!parsed.success)
      throw runtimeProtocolError('AI runtime ask-user history failed protocol validation');
    return parsed.data;
  }

  async listAttention(
    conversationIds: string[],
    runtimeKind?: AssistantRuntimeKind,
  ): Promise<AssistantAttentionView[]> {
    if (runtimeKind === 'local_agent')
      throw createResultClientError('Local Agent attention requires Desktop', 'NOT_SUPPORTED');
    const request = AssistantAttentionListRequestSchema.parse({
      conversationIds,
      runtimeKind: 'builtin',
    });
    const result = await this.httpClient.post<unknown>(this.attentionListUrl, request);
    return AssistantAttentionListResponseSchema.parse(unwrapOrThrowError(result)).items;
  }

  async acknowledgeAttention(
    conversationId: string,
    revision: number,
    runtimeKind?: AssistantRuntimeKind,
  ): Promise<boolean> {
    if (runtimeKind === 'local_agent')
      throw createResultClientError('Local Agent attention requires Desktop', 'NOT_SUPPORTED');
    const request = AssistantAttentionAckRequestSchema.parse({
      conversationId,
      revision,
      runtimeKind: 'builtin',
    });
    const result = await this.httpClient.post<unknown>(this.attentionAckUrl, request);
    return AssistantAttentionAckResponseSchema.parse(unwrapOrThrowError(result)).acknowledged;
  }

  async listMessages(
    conversationId: string,
    runtimeKind?: AssistantRuntimeKind,
    beforeCreatedAt?: number,
  ): Promise<AssistantRuntimeHistoryView> {
    if (runtimeKind === 'local_agent' || beforeCreatedAt !== undefined)
      throw createResultClientError('Local Agent history requires Desktop', 'NOT_SUPPORTED');
    const request = AssistantRuntimeHistoryClientRequestSchema.parse({
      conversationId,
      ...(runtimeKind ? { runtimeKind } : {}),
    });
    const result = await this.httpClient.post<unknown>(this.historyUrl, request);
    const parsed = AssistantRuntimeHistoryViewSchema.safeParse(unwrapOrThrowError(result));
    if (!parsed.success) {
      throw runtimeProtocolError('AI runtime history failed protocol validation');
    }
    return parsed.data;
  }

  async deleteConversation(
    conversationId: string,
    runtimeKind?: AssistantRuntimeKind,
  ): Promise<boolean> {
    if (runtimeKind === 'local_agent')
      throw createResultClientError('Local Agent history requires Desktop', 'NOT_SUPPORTED');
    const request = AssistantRuntimeHistoryClientRequestSchema.parse({
      conversationId,
      ...(runtimeKind ? { runtimeKind } : {}),
    });
    const result = await this.httpClient.post<unknown>(this.deleteUrl, request);
    const parsed = AssistantRuntimeConversationDeleteResultSchema.safeParse(
      unwrapOrThrowError(result),
    );
    if (!parsed.success) {
      throw runtimeProtocolError('AI runtime delete failed protocol validation');
    }
    return parsed.data.deleted;
  }

  async streamMessage(
    command: AssistantRuntimeMessageCommand,
    handlers: AssistantRuntimeHandlers,
    signal?: AbortSignal,
  ): Promise<void> {
    const validatedCommand = validateMessageCommand(command);
    if (validatedCommand.memoryRefs?.length) {
      throw createResultClientError('Memory references require Desktop', 'NOT_SUPPORTED');
    }
    if (validatedCommand.runtimeKind === 'local_agent')
      throw createResultClientError('Local Agent execution requires Desktop', 'NOT_SUPPORTED');
    let response: Response;
    try {
      response = await this.httpClient.stream(this.streamUrl, {
        method: 'POST',
        body: validatedCommand,
        signal,
      });
    } catch (error) {
      if (isAbortLikeError(error) || signal?.aborted) {
        throw createResultClientError('请求已取消', 'ABORTED');
      }
      throw error;
    }

    if (!response.ok) {
      throw await createResultClientErrorFromResponse(
        response,
        `AI runtime request failed: ${response.status}`,
      );
    }

    let terminalSeen = false;
    try {
      for await (const frame of parseSSE(response)) {
        if (frame.event === 'runtime') {
          if (!frame.data) throw runtimeProtocolError('AI runtime event frame is missing data');
          const parsed = AssistantRuntimeEventSchema.safeParse(parseJson(frame.data, 'event'));
          if (!parsed.success) {
            throw runtimeProtocolError('AI runtime event failed protocol validation');
          }
          handlers.onEvent?.(parsed.data);
          if (TERMINAL_TYPES.has(parsed.data.type)) {
            terminalSeen = true;
            return;
          }
          if (parsed.data.type === 'assistant.ask_user.required') return;
          continue;
        }

        if (frame.event === 'error') {
          throw parseTransportError(frame.data ? parseJson(frame.data, 'error') : undefined);
        }

        throw runtimeProtocolError(`AI runtime received unknown SSE event '${frame.event}'`);
      }
    } catch (error) {
      if (isAbortLikeError(error) || signal?.aborted) {
        throw createResultClientError('请求已取消', 'ABORTED');
      }
      throw error;
    }

    if (!terminalSeen) {
      throw createResultClientError(
        'AI runtime stream ended before a terminal event',
        'STREAM_TERMINATED',
      );
    }
  }

  async decideToolApproval(command: AssistantRuntimeApprovalCommand): Promise<boolean> {
    const validated = AssistantRuntimeApprovalCommandSchema.parse(command);
    const result = await this.httpClient.post<unknown>('/ai/runtime/assistant/approval', validated);
    const parsed = AssistantRuntimeApprovalResultSchema.safeParse(unwrapOrThrowError(result));
    if (!parsed.success)
      throw runtimeProtocolError('AI runtime approval failed protocol validation');
    return parsed.data.accepted;
  }

  async answerToolSuspension(command: AssistantRuntimeToolAnswerCommand): Promise<boolean> {
    const validated = AssistantRuntimeToolAnswerCommandSchema.parse(command);
    const result = await this.httpClient.post<unknown>('/ai/runtime/assistant/answer', validated);
    const parsed = AssistantRuntimeToolAnswerResultSchema.safeParse(unwrapOrThrowError(result));
    if (!parsed.success) throw runtimeProtocolError('AI runtime answer failed protocol validation');
    return parsed.data.accepted;
  }

  async cancelRun(runId: string, runtimeKind?: AssistantRuntimeKind): Promise<boolean> {
    if (runtimeKind === 'local_agent')
      throw createResultClientError('Local Agent execution requires Desktop', 'NOT_SUPPORTED');
    const command = AssistantRuntimeClientCommandSchema.parse({
      type: 'cancel_run',
      runId,
      ...(runtimeKind ? { runtimeKind } : {}),
    });
    const result = await this.httpClient.post<unknown>(this.cancelUrl, command);
    const parsed = AssistantRuntimeCancelResultSchema.safeParse(unwrapOrThrowError(result));
    if (!parsed.success) {
      throw runtimeProtocolError('AI runtime cancel failed protocol validation');
    }
    return parsed.data.cancelled;
  }
}

export class AssistantRuntimeIpcClient implements AssistantRuntimeClient {
  constructor(private readonly ipcClient: IResultIpcClient) {}

  async listAskUserSuspensions(conversationId: string, runtimeKind?: AssistantRuntimeKind) {
    const request = AssistantRuntimeHistoryClientRequestSchema.parse({
      conversationId,
      ...(runtimeKind ? { runtimeKind } : {}),
    });
    const result = await this.ipcClient.invoke<unknown>(
      AIChannels.RUNTIME_ASSISTANT_ASK_USER_PENDING,
      request,
    );
    const parsed = AssistantRuntimeAskUserSuspensionsSchema.safeParse(unwrapOrThrowError(result));
    if (!parsed.success)
      throw runtimeProtocolError('AI runtime ask-user history failed protocol validation');
    return parsed.data;
  }

  async listAttention(
    conversationIds: string[],
    runtimeKind?: AssistantRuntimeKind,
  ): Promise<AssistantAttentionView[]> {
    const request = AssistantAttentionListRequestSchema.parse({
      conversationIds,
      ...(runtimeKind ? { runtimeKind } : {}),
    });
    const result = await this.ipcClient.invoke<unknown>(
      AIChannels.RUNTIME_ASSISTANT_ATTENTION_LIST,
      request,
    );
    return AssistantAttentionListResponseSchema.parse(unwrapOrThrowError(result)).items;
  }

  async acknowledgeAttention(
    conversationId: string,
    revision: number,
    runtimeKind?: AssistantRuntimeKind,
  ): Promise<boolean> {
    const request = AssistantAttentionAckRequestSchema.parse({
      conversationId,
      revision,
      ...(runtimeKind ? { runtimeKind } : {}),
    });
    const result = await this.ipcClient.invoke<unknown>(
      AIChannels.RUNTIME_ASSISTANT_ATTENTION_ACK,
      request,
    );
    return AssistantAttentionAckResponseSchema.parse(unwrapOrThrowError(result)).acknowledged;
  }

  async listMessages(
    conversationId: string,
    runtimeKind?: AssistantRuntimeKind,
    beforeCreatedAt?: number,
  ): Promise<AssistantRuntimeHistoryView> {
    const request = AssistantRuntimeHistoryReadRequestSchema.parse({
      conversationId,
      ...(beforeCreatedAt === undefined ? {} : { beforeCreatedAt }),
      ...(runtimeKind ? { runtimeKind } : {}),
    });
    const result = await this.ipcClient.invoke<unknown>(
      AIChannels.RUNTIME_ASSISTANT_HISTORY,
      request,
    );
    const parsed = AssistantRuntimeHistoryViewSchema.safeParse(unwrapOrThrowError(result));
    if (!parsed.success) {
      throw runtimeProtocolError('AI runtime history failed protocol validation');
    }
    return parsed.data;
  }

  async deleteConversation(
    conversationId: string,
    runtimeKind?: AssistantRuntimeKind,
  ): Promise<boolean> {
    const request = AssistantRuntimeHistoryClientRequestSchema.parse({
      conversationId,
      ...(runtimeKind ? { runtimeKind } : {}),
    });
    const result = await this.ipcClient.invoke<unknown>(
      AIChannels.RUNTIME_ASSISTANT_DELETE,
      request,
    );
    const parsed = AssistantRuntimeConversationDeleteResultSchema.safeParse(
      unwrapOrThrowError(result),
    );
    if (!parsed.success) {
      throw runtimeProtocolError('AI runtime delete failed protocol validation');
    }
    return parsed.data.deleted;
  }

  async streamMessage(
    command: AssistantRuntimeMessageCommand,
    handlers: AssistantRuntimeHandlers,
    signal?: AbortSignal,
  ): Promise<void> {
    const validatedCommand = validateMessageCommand(command);
    const bridge = this.ipcClient.getBridge?.();
    if (!bridge) {
      throw createResultClientError(
        'AI runtime requires Desktop IPC stream bridge',
        'NOT_SUPPORTED',
      );
    }

    const streamId = createStreamId();
    let settled = false;
    let abortRequested = signal?.aborted ?? false;
    let activeRunId: string | undefined;
    let resolveStream!: () => void;
    let rejectStream!: (error: unknown) => void;
    const completion = new Promise<void>((resolve, reject) => {
      resolveStream = resolve;
      rejectStream = reject;
    });

    const cleanup = () => {
      bridge.off(AIStreamChannels.RUNTIME_ASSISTANT_EVENT, onRuntimeEvent);
      bridge.off(AIStreamChannels.RUNTIME_ASSISTANT_ERROR, onTransportError);
      signal?.removeEventListener('abort', onAbort);
    };
    const settleOk = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolveStream();
    };
    const settleError = (error: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectStream(error);
    };
    const requestRuntimeCancel = () => {
      if (!activeRunId) return;
      void this.cancelRun(activeRunId, validatedCommand.runtimeKind).catch(() => undefined);
    };
    const onAbort = () => {
      abortRequested = true;
      requestRuntimeCancel();
    };
    const onRuntimeEvent = (...args: unknown[]) => {
      const envelope = lastArg<{ streamId?: unknown; event?: unknown }>(args);
      if (!envelope || envelope.streamId !== streamId) return;
      const parsed = AssistantRuntimeEventSchema.safeParse(envelope.event);
      if (!parsed.success) {
        settleError(runtimeProtocolError('AI runtime IPC event failed protocol validation'));
        return;
      }
      if (parsed.data.type === 'assistant.run.started') {
        activeRunId = parsed.data.runId;
        if (abortRequested) requestRuntimeCancel();
      }
      handlers.onEvent?.(parsed.data);
      if (TERMINAL_TYPES.has(parsed.data.type)) {
        if (abortRequested) settleError(createResultClientError('请求已取消', 'ABORTED'));
        else settleOk();
      } else if (parsed.data.type === 'assistant.ask_user.required') {
        settleOk();
      }
    };
    const onTransportError = (...args: unknown[]) => {
      const envelope = lastArg<{
        streamId?: unknown;
        code?: unknown;
        message?: unknown;
      }>(args);
      if (!envelope || envelope.streamId !== streamId) return;
      settleError(parseTransportError(envelope));
    };

    bridge.on(AIStreamChannels.RUNTIME_ASSISTANT_EVENT, onRuntimeEvent);
    bridge.on(AIStreamChannels.RUNTIME_ASSISTANT_ERROR, onTransportError);
    signal?.addEventListener('abort', onAbort, { once: true });

    try {
      const start = await this.ipcClient.invoke<void>(AIChannels.RUNTIME_ASSISTANT_START, {
        streamId,
        command: validatedCommand,
      });
      unwrapOrThrowError(start);
    } catch (error) {
      cleanup();
      throw error;
    }

    await completion;
  }

  async decideToolApproval(command: AssistantRuntimeApprovalCommand): Promise<boolean> {
    const validated = AssistantRuntimeApprovalCommandSchema.parse(command);
    const result = await this.ipcClient.invoke<unknown>(
      AIChannels.RUNTIME_ASSISTANT_APPROVAL,
      validated,
    );
    const parsed = AssistantRuntimeApprovalResultSchema.safeParse(unwrapOrThrowError(result));
    if (!parsed.success)
      throw runtimeProtocolError('AI runtime approval failed protocol validation');
    return parsed.data.accepted;
  }

  async answerToolSuspension(
    command: AssistantRuntimeToolAnswerCommand,
    handlers?: AssistantRuntimeHandlers,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const validated = AssistantRuntimeToolAnswerCommandSchema.parse(command);
    const bridge = this.ipcClient.getBridge?.();
    if (!bridge) {
      throw createResultClientError(
        'AI runtime requires Desktop IPC stream bridge',
        'NOT_SUPPORTED',
      );
    }
    const streamId = createStreamId();
    let settled = false;
    let abortRequested = signal?.aborted ?? false;
    let activeRunId: string | undefined;
    let resolveStream!: () => void;
    let rejectStream!: (error: unknown) => void;
    const completion = new Promise<void>((resolve, reject) => {
      resolveStream = resolve;
      rejectStream = reject;
    });
    const cleanup = () => {
      bridge.off(AIStreamChannels.RUNTIME_ASSISTANT_EVENT, onRuntimeEvent);
      bridge.off(AIStreamChannels.RUNTIME_ASSISTANT_ERROR, onTransportError);
      signal?.removeEventListener('abort', onAbort);
    };
    const settleOk = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolveStream();
    };
    const settleError = (error: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectStream(error);
    };
    const requestRuntimeCancel = () => {
      if (!activeRunId) return;
      void this.cancelRun(activeRunId, validated.runtimeKind).catch(() => undefined);
    };
    const onAbort = () => {
      abortRequested = true;
      requestRuntimeCancel();
    };
    const onRuntimeEvent = (...args: unknown[]) => {
      const envelope = lastArg<{ streamId?: unknown; event?: unknown }>(args);
      if (!envelope || envelope.streamId !== streamId) return;
      const parsed = AssistantRuntimeEventSchema.safeParse(envelope.event);
      if (!parsed.success) {
        settleError(runtimeProtocolError('AI runtime IPC event failed protocol validation'));
        return;
      }
      if (parsed.data.type === 'assistant.run.started') {
        activeRunId = parsed.data.runId;
        if (abortRequested) requestRuntimeCancel();
      }
      handlers?.onEvent?.(parsed.data);
      if (TERMINAL_TYPES.has(parsed.data.type)) {
        if (abortRequested) settleError(createResultClientError('请求已取消', 'ABORTED'));
        else settleOk();
      }
    };
    const onTransportError = (...args: unknown[]) => {
      const envelope = lastArg<{
        streamId?: unknown;
        code?: unknown;
        message?: unknown;
      }>(args);
      if (!envelope || envelope.streamId !== streamId) return;
      settleError(parseTransportError(envelope));
    };

    bridge.on(AIStreamChannels.RUNTIME_ASSISTANT_EVENT, onRuntimeEvent);
    bridge.on(AIStreamChannels.RUNTIME_ASSISTANT_ERROR, onTransportError);
    signal?.addEventListener('abort', onAbort, { once: true });

    try {
      // The invoke only claims the answer and returns the background stream id;
      // the continuation itself arrives as push events and settles on terminal.
      const result = await this.ipcClient.invoke<unknown>(AIChannels.RUNTIME_ASSISTANT_ANSWER, {
        streamId,
        command: validated,
      });
      const parsed = AssistantRuntimeToolAnswerResultSchema.safeParse(unwrapOrThrowError(result));
      if (!parsed.success)
        throw runtimeProtocolError('AI runtime answer failed protocol validation');
      if (!parsed.data.accepted) {
        cleanup();
        return false;
      }
      if (!parsed.data.streamId) {
        // Cancellation or an unsure answer has no resumed turn to follow.
        cleanup();
        return true;
      }
      if (parsed.data.streamId !== streamId) {
        cleanup();
        throw runtimeProtocolError('AI runtime answer returned a foreign stream');
      }
      await completion;
      return true;
    } catch (error) {
      cleanup();
      throw error;
    }
  }

  async cancelRun(runId: string, runtimeKind?: AssistantRuntimeKind): Promise<boolean> {
    const command = AssistantRuntimeClientCommandSchema.parse({
      type: 'cancel_run',
      runId,
      ...(runtimeKind ? { runtimeKind } : {}),
    });
    const result = await this.ipcClient.invoke<unknown>(
      AIChannels.RUNTIME_ASSISTANT_CANCEL,
      command,
    );
    const parsed = AssistantRuntimeCancelResultSchema.safeParse(unwrapOrThrowError(result));
    if (!parsed.success) {
      throw runtimeProtocolError('AI runtime cancel failed protocol validation');
    }
    return parsed.data.cancelled;
  }
}

export function createAssistantRuntimeHttpClient(
  httpClient: IResultHttpClient,
): AssistantRuntimeClient {
  return new AssistantRuntimeHttpClient(httpClient);
}

export function createAssistantRuntimeIpcClient(
  ipcClient: IResultIpcClient,
): AssistantRuntimeClient {
  return new AssistantRuntimeIpcClient(ipcClient);
}
