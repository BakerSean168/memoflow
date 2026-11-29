import { randomUUID } from 'node:crypto';
import type { AgentController, AgentControllerEvent } from '@mastra/core/agent-controller';
import {
  MASTRA_RESOURCE_ID_KEY,
  MASTRA_THREAD_ID_KEY,
  RequestContext,
} from '@mastra/core/request-context';
import {
  AssistantToolNameSchema,
  type AssistantRuntimeApprovalCommand,
  type AssistantRuntimeAskUserAnswers,
  type AssistantRuntimeAskUserQuestion,
  type AssistantRuntimeToolAnswerCommand,
  type AIChatPermissionMode,
  type AssistantRuntimeAttachment,
  type AssistantRuntimeEvent,
  type AssistantRuntimeSelectedEntity,
} from '@memoflow/ai-contracts';
import type { ExecutionContext } from '@memoflow/transport-contracts';
import type { ResolvedAIModel } from '../models';
import type { IAIExecutionRecordPort } from '../../application/ports';
import type { PermissionRepository } from '../../permissions';
import { memoFlowToolPolicy, recordMemoFlowToolDecision } from '../tools/product-tool-policy';
import { buildAskUserAnswers, readAskUserQuestions } from '../tools/ask-user-tool';
import { projectAssistantToolDetail } from './assistant-activity-detail';
import type { AssistantHistoryService } from './assistant-history.service';
import { AsyncEventQueue } from './async-event-queue';
import { projectAssistantUsage, type AssistantUsageSnapshot } from './assistant-observability';
import { AssistantTurnObservability } from './assistant-turn-observability';
import {
  readAIProviderFailureDiagnostics,
  toAIPublicFailure,
} from '../../../shared/ai-public-failure';
import { createLogger } from '@memoflow/utils/logger';

const logger = createLogger('AssistantTurnSession');

function messageText(event: Extract<AgentControllerEvent, { type: 'message_start' }>): string {
  const parts = event.message.content.parts;
  return parts
    .filter(
      (part): part is typeof part & { type: 'text'; text: string } =>
        part.type === 'text' && 'text' in part && typeof part.text === 'string',
    )
    .map((part) => part.text)
    .join('');
}

function publicRuntimeError(error?: unknown): {
  code: string;
  message: string;
} {
  const failure = toAIPublicFailure(error, {
    fallbackCode: 'AI_RUNTIME_TRANSPORT_ERROR',
    fallbackMessage: 'AI runtime request failed',
  });
  return { code: failure.code, message: failure.message };
}

function reasoningText(event: Extract<AgentControllerEvent, { type: 'message_start' }>): string {
  return event.message.content.parts
    .flatMap((part) => {
      if (part.type !== 'reasoning') return [];
      const record = part as { reasoning?: unknown; text?: unknown };
      const text =
        typeof record.reasoning === 'string'
          ? record.reasoning
          : typeof record.text === 'string'
            ? record.text
            : undefined;
      return text ? [text] : [];
    })
    .join('');
}

export type ActiveAssistantTurn = {
  readonly identityId: string;
  readonly abort: () => boolean;
  readonly conversationId: string;
  readonly decide: (
    command: AssistantRuntimeApprovalCommand,
    context: ExecutionContext,
  ) => Promise<boolean>;
  readonly answer: (
    command: AssistantRuntimeToolAnswerCommand,
    context: ExecutionContext,
  ) => boolean;
};

export type AssistantTurnInput = {
  identityId: string;
  /** Host request context carries requestId/traceId; credentials never enter it. */
  context?: ExecutionContext;
  conversationId: string;
  content: string;
  providerId?: string;
  modelId?: string;
  agentInstanceId?: string;
  conversationBusinessPreset?: import('@memoflow/ai-contracts').PermissionPreset;
  permissionMode?: AIChatPermissionMode;
  locale?: 'zh-CN' | 'en-US';
  attachments?: readonly AssistantRuntimeAttachment[];
  selectedEntities?: readonly AssistantRuntimeSelectedEntity[];
  signal?: AbortSignal;
};

/** One native turn: ownership, approval, cancellation and event sequencing stay together. */
export class AssistantTurnSession {
  constructor(
    private readonly deps: {
      permissions: PermissionRepository;
      session: Awaited<ReturnType<AgentController['createSession']>>;
      activeRuns: Map<string, ActiveAssistantTurn>;
      requestContext: RequestContext;
      model: ResolvedAIModel;
      startedAt: number;
      executionRecordPort?: IAIExecutionRecordPort;
      history: Pick<AssistantHistoryService, 'appendRuntimeRecord'>;
    },
  ) {}

  async *run(input: AssistantTurnInput): AsyncGenerator<AssistantRuntimeEvent, void, void> {
    const { session, requestContext, model: resolvedModel, startedAt, activeRuns } = this.deps;
    const queue = new AsyncEventQueue<AssistantRuntimeEvent>();
    const fallbackRunId = `turn:${input.conversationId}:${randomUUID()}`;
    let runId = '';
    let sequence = 0;
    let lastText = '';
    let assistantMessageId: string | undefined;
    let lastRuntimeError: { code: string; message: string } | undefined;
    const recordRuntimeFailure = (error: unknown): void => {
      lastRuntimeError = publicRuntimeError(error);
      logger.warn('Assistant turn runtime failure', {
        requestId: input.context?.requestId,
        conversationId: input.conversationId,
        modelId: resolvedModel.modelId,
        agentInstanceId: input.agentInstanceId,
        code: lastRuntimeError.code,
        ...readAIProviderFailureDiagnostics(error),
      });
    };
    let lastUsage: AssistantUsageSnapshot | undefined;
    let terminalHistory = Promise.resolve();
    let settled = false;
    let stopping = false;
    const bindingGeneration = session.run.bindingGeneration();
    let nativeRunId: string | null = null;
    const tools = new Map<
      string,
      Extract<AssistantRuntimeEvent, { type: 'assistant.approval.required' }>['data']
    >();
    const pending = new Set<string>();
    const suspensions = new Set<string>();
    const questions = new Map<string, readonly AssistantRuntimeAskUserQuestion[]>();
    /** Provider arguments for the running call, kept only to project its detail on end. */
    const toolArgs = new Map<string, unknown>();
    const ownsTurn = () =>
      !settled &&
      session.run.bindingGeneration() === bindingGeneration &&
      session.thread.getId() === input.conversationId &&
      session.identity.getOwnerId() === input.identityId &&
      session.identity.getResourceId() === input.identityId &&
      (activeRuns.get(runId || fallbackRunId)?.decide === decide ||
        activeRuns.get(runId || fallbackRunId)?.answer === answer);
    const ownsNativeRun = () => ownsTurn() && session.getCurrentRunId() === nativeRunId;

    const currentRunId = (): string => runId || fallbackRunId;

    const telemetry = new AssistantTurnObservability({
      identityId: input.identityId,
      conversationId: input.conversationId,
      agentInstanceId: input.agentInstanceId,
      context: input.context,
      model: resolvedModel,
      runId: currentRunId,
      startedAt,
      port: this.deps.executionRecordPort,
    });

    const emit = <T extends AssistantRuntimeEvent['type']>(
      type: T,
      data: Extract<AssistantRuntimeEvent, { type: T }>['data'],
    ): void => {
      const id = currentRunId();
      sequence += 1;
      queue.push({
        eventId: `${id}:${sequence}`,
        runId: id,
        conversationId: input.conversationId,
        sequence,
        createdAt: Date.now(),
        type,
        data,
      } as Extract<AssistantRuntimeEvent, { type: T }>);
    };

    /** Reasoning frames are chunks of one text; split long provider deltas on the contract bound. */
    const emitReasoning = (delta: string): void => {
      for (let offset = 0; offset < delta.length; offset += 4_000) {
        const chunk = delta.slice(offset, offset + 4_000);
        if (chunk) emit('assistant.reasoning.delta', { content: chunk });
      }
    };

    const settle = (
      type: 'assistant.run.completed' | 'assistant.run.failed' | 'assistant.run.cancelled',
    ): void => {
      if (settled) return;
      if (type !== 'assistant.run.completed') {
        terminalHistory = this.deps.history.appendRuntimeRecord({
          identityId: input.identityId,
          conversationId: input.conversationId,
          runOutcome: {
            runId: currentRunId(),
            status: type === 'assistant.run.failed' ? 'failed' : 'cancelled',
          },
        });
        // Observe immediately; the generator's finally owns the awaited write,
        // including when the HTTP/IPC reader disconnects before the final event.
        terminalHistory.catch(() => {});
      }
      telemetry.finishPhases(type, lastRuntimeError?.code);
      for (const toolCallId of pending) {
        emit('assistant.approval.resolved', {
          toolCallId,
          resolution: type === 'assistant.run.cancelled' ? 'cancelled' : 'failed',
        });
      }
      pending.clear();
      for (const toolCallId of suspensions) {
        const pendingQuestions = questions.get(toolCallId);
        emit('assistant.ask_user.resolved', {
          toolCallId,
          resolution: type === 'assistant.run.cancelled' ? 'cancelled' : 'failed',
          ...(pendingQuestions?.length ? { questions: [...pendingQuestions] } : {}),
        });
      }
      suspensions.clear();
      questions.clear();
      settled = true;
      if (type === 'assistant.run.completed') {
        emit(type, {
          content: lastText,
          ...(assistantMessageId ? { assistantMessageId } : {}),
        });
      } else if (type === 'assistant.run.failed') {
        emit(type, lastRuntimeError ?? publicRuntimeError());
      } else {
        emit(type, { reason: 'aborted' });
      }

      telemetry.recordOutcome(type, lastUsage, lastRuntimeError?.code);
      if (activeRuns.get(currentRunId())?.decide === decide) activeRuns.delete(currentRunId());
      queue.end();
    };

    const abort = (): boolean => {
      if (!ownsTurn() || stopping || (runId && !ownsNativeRun())) return false;
      stopping = true;
      for (const toolCallId of pending)
        emit('assistant.approval.resolved', {
          toolCallId,
          resolution: 'cancelled',
        });
      pending.clear();
      // Native startup can clear an earlier abort and assign its id before agent_start.
      // Keep the reservation and replay Stop only once that run is bound.
      if (!runId) nativeRunId = session.getCurrentRunId();
      else session.abortRun();
      return true;
    };
    const onAbort = (): void => {
      if (!abort() && !stopping) settle('assistant.run.cancelled');
    };
    const decide = async (
      command: AssistantRuntimeApprovalCommand,
      context: ExecutionContext,
    ): Promise<boolean> => {
      if (
        !ownsNativeRun() ||
        stopping ||
        session.run.isAbortRequested() ||
        !pending.has(command.toolCallId) ||
        !session.approval.isArmed() ||
        session.approval.getToolCallId() !== command.toolCallId
      )
        return false;
      const tool = tools.get(command.toolCallId);
      if (!tool) return false;
      pending.delete(command.toolCallId);
      const decisionContext = new RequestContext(requestContext.entries());
      decisionContext.setRaw('identityId', input.identityId);
      decisionContext.setRaw('executionContext', context);
      decisionContext.setRaw(MASTRA_RESOURCE_ID_KEY, input.identityId);
      decisionContext.setRaw(MASTRA_THREAD_ID_KEY, input.conversationId);
      session.respondToToolApproval({
        decision: command.decision,
        toolCallId: command.toolCallId,
        requestContext: decisionContext,
      });
      if (session.approval.isArmed()) {
        pending.add(command.toolCallId);
        return false;
      }
      const approvalHistory = this.deps.history.appendRuntimeRecord({
        identityId: input.identityId,
        conversationId: input.conversationId,
        approvalReceipt: {
          runId: currentRunId(),
          toolCallId: command.toolCallId,
          toolName: tool.toolName,
          category: tool.category,
          risk: 'high',
          decision: command.decision,
        },
      });
      telemetry.approvalResolved(command.toolCallId, command.decision);
      emit('assistant.approval.resolved', {
        toolCallId: command.toolCallId,
        resolution: command.decision === 'approve' ? 'approved' : 'declined',
      });
      await Promise.all([
        approvalHistory,
        recordMemoFlowToolDecision(
          this.deps.permissions,
          tool.toolName,
          decisionContext,
          command.decision,
        ),
      ]);
      return true;
    };
    const answer = (
      command: AssistantRuntimeToolAnswerCommand,
      context: ExecutionContext,
    ): boolean => {
      if (
        command.action !== 'answer' ||
        !ownsNativeRun() ||
        stopping ||
        session.run.isAbortRequested() ||
        !suspensions.has(command.toolCallId)
      )
        return false;
      const suspension = session.suspensions.get({
        toolCallId: command.toolCallId,
      });
      const pendingQuestions = questions.get(command.toolCallId);
      if (
        !suspension ||
        suspension.runId !== runId ||
        suspension.threadId !== input.conversationId ||
        suspension.resourceId !== input.identityId ||
        !pendingQuestions?.length
      )
        return false;
      const answers: AssistantRuntimeAskUserAnswers | null = buildAskUserAnswers(
        pendingQuestions,
        command,
      );
      if (!answers) return false;
      suspensions.delete(command.toolCallId);
      questions.delete(command.toolCallId);
      const answerContext = new RequestContext(requestContext.entries());
      answerContext.setRaw('identityId', input.identityId);
      answerContext.setRaw('executionContext', context);
      answerContext.setRaw(MASTRA_RESOURCE_ID_KEY, input.identityId);
      answerContext.setRaw(MASTRA_THREAD_ID_KEY, input.conversationId);
      session
        .respondToToolSuspension({
          resumeData: answers,
          toolCallId: command.toolCallId,
          requestContext: answerContext,
        })
        .catch((error) => {
          lastRuntimeError = publicRuntimeError(error);
        });
      emit('assistant.ask_user.resolved', {
        toolCallId: command.toolCallId,
        resolution: 'answered',
        questions: [...pendingQuestions],
        answers,
      });
      return true;
    };
    const activeRun: ActiveAssistantTurn = {
      identityId: input.identityId,
      conversationId: input.conversationId,
      abort,
      decide,
      answer,
    };
    // Reserve synchronously before sendMessage; never let native queued follow-ups become product turns.
    activeRuns.set(fallbackRunId, activeRun);
    const unsubscribe = session.subscribe((event) => {
      if (settled) return;
      if (!ownsTurn()) {
        settle(stopping ? 'assistant.run.cancelled' : 'assistant.run.failed');
        return;
      }
      if ('threadId' in event && event.threadId && event.threadId !== input.conversationId) return;
      if (event.type === 'agent_start') {
        const nextNativeRunId = session.getCurrentRunId();
        // A native resume belongs to this turn only while it retains the native run id.
        if (runId || nativeRunId) {
          if (nextNativeRunId !== nativeRunId) {
            settle(stopping ? 'assistant.run.cancelled' : 'assistant.run.failed');
            return;
          }
          if (runId) return;
        }
        nativeRunId = nextNativeRunId;
        runId = nextNativeRunId ?? fallbackRunId;
        activeRuns.delete(fallbackRunId);
        activeRuns.set(runId, activeRun);
        const now = Date.now();
        telemetry.started(now);
        emit('assistant.run.started', {
          modelId: resolvedModel.modelId,
          providerId: resolvedModel.providerId,
        });
        if (stopping) session.abortRun();
        return;
      }
      if (!ownsNativeRun()) return;
      if (stopping) {
        if (event.type === 'agent_end') settle('assistant.run.cancelled');
        return;
      }
      if (event.type === 'tool_suspended') {
        if (event.toolName !== 'ask_user' || !event.toolCallId || event.toolCallId.length > 512) {
          abort();
          return;
        }
        const suspension = session.suspensions.get({
          toolCallId: event.toolCallId,
        });
        const raw = event.suspendPayload;
        if (
          !suspension ||
          suspension.runId !== runId ||
          suspension.threadId !== input.conversationId ||
          suspension.resourceId !== input.identityId ||
          !raw ||
          typeof raw !== 'object' ||
          Array.isArray(raw)
        ) {
          abort();
          return;
        }
        const payload = raw as Record<string, unknown>;
        const pendingQuestions = readAskUserQuestions(payload);
        if (!pendingQuestions) {
          abort();
          return;
        }
        questions.set(event.toolCallId, pendingQuestions);
        suspensions.add(event.toolCallId);
        emit('assistant.ask_user.required', {
          toolCallId: event.toolCallId,
          questions: [...pendingQuestions],
        });
        return;
      }
      if (event.type === 'tool_suspension_cancelled') {
        suspensions.delete(event.toolCallId);
        const cancelledQuestions = questions.get(event.toolCallId);
        questions.delete(event.toolCallId);
        emit('assistant.ask_user.resolved', {
          toolCallId: event.toolCallId,
          resolution: 'cancelled',
          ...(cancelledQuestions?.length ? { questions: [...cancelledQuestions] } : {}),
        });
        return;
      }
      if (event.type === 'tool_start' && event.toolName === 'ask_user') return;
      if (event.type === 'tool_start' || event.type === 'tool_approval_required') {
        const name = AssistantToolNameSchema.safeParse(event.toolName);
        const policy = memoFlowToolPolicy(event.toolName);
        if (!name.success || !policy || event.toolCallId.length > 512 || !event.toolCallId) {
          abort();
          return;
        }
        const category = policy.category;
        if (category !== 'read' && category !== 'edit' && category !== 'execute') return;
        const now = Date.now();
        telemetry.toolActivity(now);
        const tool = {
          toolCallId: event.toolCallId,
          toolName: name.data,
          category,
          risk: policy.requireApproval ? ('high' as const) : ('low' as const),
        };
        tools.set(event.toolCallId, tool);
        toolArgs.set(event.toolCallId, event.args);
        if (event.type === 'tool_approval_required') {
          if (stopping) {
            abort();
            return;
          }
          telemetry.approvalRequired(event.toolCallId, now);
          pending.add(event.toolCallId);
          emit('assistant.approval.required', tool);
        } else {
          telemetry.toolStarted(event.toolCallId, now);
          const detail = projectAssistantToolDetail({
            toolName: tool.toolName,
            args: event.args,
          });
          emit('assistant.activity', {
            activityType: 'tool',
            ...tool,
            state: 'running',
            ...(detail ? { detail } : {}),
          });
        }
        return;
      }
      if (event.type === 'tool_end') {
        const now = Date.now();
        telemetry.toolEnded(event.toolCallId, event.isError, event.denied, now);
        const tool = tools.get(event.toolCallId);
        if (tool) {
          const detail = projectAssistantToolDetail({
            toolName: tool.toolName,
            args: toolArgs.get(event.toolCallId),
            result: event.result,
          });
          emit('assistant.activity', {
            activityType: 'tool',
            ...tool,
            state: event.denied ? 'denied' : event.isError ? 'failed' : 'completed',
            ...(detail ? { detail } : {}),
          });
        }
        tools.delete(event.toolCallId);
        toolArgs.delete(event.toolCallId);
        return;
      }
      if (event.type === 'message_start' && event.message.role === 'assistant') {
        assistantMessageId = event.message.id;
        lastText = messageText(event);
        if (lastText) {
          telemetry.firstToken();
          emit('assistant.message.delta', { content: lastText });
        }
        // A non-streaming provider delivers reasoning whole with the message.
        const reasoning = reasoningText(event);
        if (reasoning) emitReasoning(reasoning);
        return;
      }
      if (
        event.type === 'message_update' &&
        event.id === assistantMessageId &&
        event.event.type === 'reasoning-delta'
      ) {
        emitReasoning(event.event.delta);
        return;
      }
      if (event.type === 'message_update' && event.id === assistantMessageId) {
        if (event.event.type === 'text-delta') {
          telemetry.firstToken();
          lastText += event.event.delta;
          emit('assistant.message.delta', { content: event.event.delta });
        }
        return;
      }
      if (event.type === 'usage_update') {
        lastUsage = {
          promptTokens: event.usage.promptTokens,
          completionTokens: event.usage.completionTokens,
          totalTokens: event.usage.totalTokens,
        };
        emit('assistant.usage.updated', projectAssistantUsage(resolvedModel.modelId, lastUsage));
        return;
      }
      if (event.type === 'error') {
        recordRuntimeFailure(event.error);
        return;
      }
      if (event.type === 'agent_end') {
        if (event.reason === 'aborted') settle('assistant.run.cancelled');
        else if (event.reason === 'error') settle('assistant.run.failed');
        else if (event.reason === 'suspended') {
          settled = true;
          telemetry.finishPhases('assistant.run.completed');
          telemetry.recordOutcome('assistant.run.completed', lastUsage);
          if (activeRuns.get(currentRunId())?.decide === decide) activeRuns.delete(currentRunId());
          queue.end();
        } else if (pending.size) {
          abort();
          settle('assistant.run.failed');
        } else settle('assistant.run.completed');
      }
    });

    input.signal?.addEventListener('abort', onAbort, { once: true });
    if (input.signal?.aborted) {
      stopping = true;
      settle('assistant.run.cancelled');
    }
    const sending = settled
      ? Promise.resolve()
      : session
          .sendMessage({
            content: input.content,
            files: input.attachments?.map((attachment) => ({
              data: attachment.data,
              mediaType: attachment.mediaType,
              ...(attachment.filename ? { filename: attachment.filename } : {}),
            })),
            requestContext,
          })
          .then(() => {
            // Startup may end without agent_start/agent_end (for example a rejected delivery).
            if (stopping) settle('assistant.run.cancelled');
          })
          .catch((error) => {
            if (settled) return;
            const wasStopping = stopping;
            if (pending.size) abort();
            recordRuntimeFailure(error);
            settle(wasStopping ? 'assistant.run.cancelled' : 'assistant.run.failed');
          });

    try {
      while (true) {
        const next = await queue.next();
        if (next.done) break;
        yield next.value;
      }
    } finally {
      input.signal?.removeEventListener('abort', onAbort);
      if (!settled) {
        abort();
        await sending;
      }
      unsubscribe();
      if (activeRuns.get(currentRunId()) === activeRun) activeRuns.delete(currentRunId());
      await telemetry.flush();
      await terminalHistory;
    }
  }
}
