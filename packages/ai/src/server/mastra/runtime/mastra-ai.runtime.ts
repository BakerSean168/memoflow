import type { AIChatPermissionMode } from '@memoflow/ai-contracts';
import type { PermissionRepository } from '../../permissions';
import type { ExternalWorkflowInvocation } from './workflow-runtime.port';
import { MastraDurableWorkflowRuntime } from './mastra-durable-workflow.runtime';
import {
  applyMemoFlowSessionToolPolicy,
  memoFlowToolCategory,
  memoFlowToolPolicy,
} from '../tools/product-tool-policy';
import { AgentController, type Session } from '@mastra/core/agent-controller';
import { memoFlowAskUserTool } from '../tools/ask-user-tool';
import { Mastra } from '@mastra/core/mastra';
import { RequestContext } from '@mastra/core/request-context';
import type { MastraCompositeStore } from '@mastra/core/storage';
import { Memory } from '@mastra/memory';
import {
  type AssistantRuntimeAskUserSuspension,
  type AssistantApprovalReceipt,
  type AssistantRuntimeApprovalCommand,
  type AIWorkflowResumeClientRequest,
  type AIWorkflowRunView,
  type AIWorkflowStartClientRequest,
  type AIGoalSurfaceLeaseRequest,
  type AIGoalSurfaceLeaseResponse,
  type AssistantRuntimeEvent,
  type AssistantRuntimeHistoryView,
} from '@memoflow/ai-contracts';
import type { ExecutionContext } from '@memoflow/transport-contracts';
import type {
  AIUsageSummary,
  AIModelSelectionInput,
  IAIExecutionRecordPort,
  IAIUsageReadPort,
  IAIRoutineCommandPort,
  IAIPlannerReadPort,
  IAINotificationReadPort,
  IAISelectedEntityContextReadPort,
  IAIWebResearchPort,
  IAnalyticsReadPort,
} from '../../application/ports';
import {
  createMemoFlowAssistant,
  GoalPlannerWorker,
  KnowledgeCapturePlannerWorker,
  TaskPlannerWorker,
} from '../agents';
import { createMemoFlowProductTools } from '../tools/product-tools';
import type { IGoalSurfaceLeaseRepository } from '../../application/ports/goal-surface-lease.port';
import type { MastraModelResolver } from '../models';
import type { AgentInstanceRegistry } from '../../application/agent-instance/agent-instance.registry';
import { AIExecutionError } from '../../../shared/ai-execution-error';
import type { AIContextAssemblerPort } from '../context';
import {
  ApplyGoalPlanService,
  createGoalCreateWorkflow,
  type GoalPlanMutationPort,
  ApplyTaskPlanService,
  createTaskCreateWorkflow,
  type TaskPlanMutationPort,
  ApplyKnowledgeNoteService,
  createKnowledgeCaptureWorkflow,
  type KnowledgeCaptureMutationPort,
} from '../workflows';
import type { ActiveAssistantTurn, AssistantTurnInput } from './assistant-turn-session';
import { AssistantHistoryService } from './assistant-history.service';
import type { AssistantConversationShellSource } from './assistant-conversation-shell.port';
import type { AIWorkflowRuntimePort } from './workflow-runtime.port';
import { createLogger } from '@memoflow/utils/logger';

const logger = createLogger('MastraAIRuntime');

export interface MastraAIRuntimeDependencies {
  readonly permissions: PermissionRepository;
  readonly storage: MastraCompositeStore;
  readonly modelResolver: MastraModelResolver;
  /** Host-authoritative last accepted selection; compatible Mastra instances share the thread. */
  readonly agentRegistry?: Pick<AgentInstanceRegistry, 'assertTurnSelection'>;
  readonly conversationShellSource: AssistantConversationShellSource;
  /** Host-owned activity projection; independent of Mastra transcript persistence. */
  readonly conversationActivity?: {
    recordActivity(identityId: string, id: string, at: number): Promise<void>;
  };
  /** Host-bound canonical Goal/Task/Reminder application mutations for ADR-052. */
  readonly goalPlanMutationPort: GoalPlanMutationPort;
  /** Host-bound canonical Task application mutation for the task.create workflow. */
  readonly taskPlanMutationPort: TaskPlanMutationPort;
  /** Host-bound canonical knowledge-note persistence mutation for knowledge.capture. */
  readonly knowledgeCaptureMutationPort?: KnowledgeCaptureMutationPort;
  /** Existing Knowledge read owner reused by GoalPlan V2 for search/reuse evidence. */
  readonly knowledgeSourcePort: import('../../application/ports').IKnowledgeSourcePort;
  /** Read-only provider-backed public web research used only by Goal planning. */
  readonly webResearchPort?: IAIWebResearchPort;
  /** Canonical runtime observability sink; host-owned and persistence-agnostic. */
  readonly executionRecordPort?: IAIExecutionRecordPort;
  /** Durable indexed usage projection for run/thread queries and workflow views. */
  readonly usageReadPort?: IAIUsageReadPort;
  readonly goalSurfaceLeaseRepository?: IGoalSurfaceLeaseRepository;
  readonly routineCommandPort: IAIRoutineCommandPort;
  readonly plannerReadPort: IAIPlannerReadPort;
  readonly notificationReadPort: IAINotificationReadPort;
  /** Owner-backed hydration for explicit Goal/Task references selected in the composer. */
  readonly selectedEntityContextReadPort: IAISelectedEntityContextReadPort;
  /** Bounded cross-owner workspace projection used by read-only assistant tools. */
  readonly analyticsReadPort: IAnalyticsReadPort;
  /** Invocation-scoped context projection; resolves canonical Product Time and budgets inputs. */
  readonly contextAssembler: AIContextAssemblerPort;
}

/** Mastra is the authoritative AI execution runtime; MemoFlow owns only product/domain truth. */
export class MastraAIRuntime implements AIWorkflowRuntimePort {
  readonly memory: Memory;
  readonly history: AssistantHistoryService;
  readonly assistant: ReturnType<typeof createMemoFlowAssistant>;
  readonly goalPlanner: GoalPlannerWorker;
  readonly goalCreateWorkflow: ReturnType<typeof createGoalCreateWorkflow>;
  readonly taskPlanner: TaskPlannerWorker;
  readonly taskCreateWorkflow: ReturnType<typeof createTaskCreateWorkflow>;
  readonly knowledgeCapturePlanner: KnowledgeCapturePlannerWorker;
  readonly knowledgeCaptureWorkflow: ReturnType<typeof createKnowledgeCaptureWorkflow>;
  readonly controller: AgentController;
  readonly mastra: Mastra;
  private readonly durableWorkflows: MastraDurableWorkflowRuntime;
  private initPromise: Promise<void> | null = null;
  private disposePromise: Promise<void> | null = null;
  private readonly activeRuns = new Map<string, ActiveAssistantTurn>();
  private readonly approvalContinuations = new Map<
    string,
    { session: Session; done: Promise<boolean> }
  >();

  constructor(private readonly deps: MastraAIRuntimeDependencies) {
    this.memory = new Memory({
      storage: deps.storage,
      options: { lastMessages: 40 },
    });
    this.history = new AssistantHistoryService(this.memory, deps.conversationShellSource);
    this.assistant = createMemoFlowAssistant({
      modelResolver: deps.modelResolver,
      memory: this.memory,
    });
    const productTools = createMemoFlowProductTools({
      permissions: deps.permissions,
      routineCommandPort: deps.routineCommandPort,
      plannerReadPort: deps.plannerReadPort,
      notificationReadPort: deps.notificationReadPort,
      analyticsReadPort: deps.analyticsReadPort,
      knowledgeSourcePort: deps.knowledgeSourcePort,
    });
    this.goalPlanner = new GoalPlannerWorker(
      deps.modelResolver,
      deps.knowledgeSourcePort,
      deps.executionRecordPort,
      deps.contextAssembler,
      deps.webResearchPort,
      Boolean(deps.knowledgeCaptureMutationPort),
    );
    this.goalCreateWorkflow = createGoalCreateWorkflow({
      planner: this.goalPlanner,
      applyService: new ApplyGoalPlanService(
        deps.goalPlanMutationPort,
        Boolean(deps.knowledgeCaptureMutationPort),
      ),
      liveActionStorage: deps.storage,
    });
    this.taskPlanner = new TaskPlannerWorker(
      deps.modelResolver,
      deps.executionRecordPort,
      deps.contextAssembler,
    );
    this.taskCreateWorkflow = createTaskCreateWorkflow({
      planner: this.taskPlanner,
      applyService: new ApplyTaskPlanService(deps.taskPlanMutationPort),
    });
    this.knowledgeCapturePlanner = new KnowledgeCapturePlannerWorker(
      deps.modelResolver,
      deps.executionRecordPort,
      deps.contextAssembler,
    );
    this.knowledgeCaptureWorkflow = createKnowledgeCaptureWorkflow({
      planner: this.knowledgeCapturePlanner,
      applyService: new ApplyKnowledgeNoteService(
        deps.knowledgeCaptureMutationPort ?? {
          async createConfirmedKnowledgeNote() {
            throw new AIExecutionError(
              'capability_unsupported',
              'Knowledge sources are read-only on Web. Save notes in MemoFlow Desktop.',
            );
          },
        },
      ),
    });
    this.controller = new AgentController({
      id: 'memoflow-assistant-controller',
      toolCategoryResolver: memoFlowToolCategory,
      storage: deps.storage,
      memory: this.memory,
      agent: this.assistant,
      modes: [
        {
          id: 'assistant',
          name: 'Assistant',
          tools: { ...productTools, ask_user: memoFlowAskUserTool },
          availableTools: [...Object.keys(productTools), 'ask_user'],
        },
      ],
      defaultModeId: 'assistant',
      disableBuiltinTools: [
        'submit_plan',
        'task_write',
        'task_update',
        'task_complete',
        'task_check',
        'subagent',
      ],
    });
    this.controller.onSessionCreated((session) => this.applySessionPolicy(session), {
      blocking: true,
    });
    this.mastra = new Mastra({
      storage: deps.storage,
      agents: {
        assistant: this.assistant,
        goalPlanner: this.goalPlanner.agent,
        taskPlanner: this.taskPlanner.agent,
        knowledgeCapturePlanner: this.knowledgeCapturePlanner.agent,
      },
      workflows: {
        goalCreate: this.goalCreateWorkflow,
        taskCreate: this.taskCreateWorkflow,
        knowledgeCapture: this.knowledgeCaptureWorkflow,
      },
      agentControllers: { assistant: this.controller },
    });
    this.durableWorkflows = new MastraDurableWorkflowRuntime({
      agentRegistry: deps.agentRegistry,
      storage: deps.storage,
      history: this.history,
      usageReadPort: deps.usageReadPort,
      goalSurfaceLeaseRepository: deps.goalSurfaceLeaseRepository,
      goalCreateWorkflow: this.goalCreateWorkflow,
      taskCreateWorkflow: this.taskCreateWorkflow,
      knowledgeCaptureWorkflow: this.knowledgeCaptureWorkflow,
    });
  }

  async assertModelSelection(input: AIModelSelectionInput): Promise<void> {
    await this.deps.modelResolver.resolve(input);
  }

  async goalEvents() {
    // BYOA slice 6 retires built-in Goal workflow event reads. The persisted
    // journal is left untouched for slice 7; no Mastra execution can produce
    // new events, so this surface no longer exposes the retired source.
    return null;
  }

  async init(): Promise<void> {
    if (!this.initPromise) {
      this.initPromise = (async () => {
        await this.deps.storage.init();
        await this.controller.init();
      })();
    }
    await this.initPromise;
  }

  async dispose(): Promise<void> {
    if (!this.disposePromise) {
      this.disposePromise = (async () => {
        for (const run of this.activeRuns.values()) run.abort();
        this.activeRuns.clear();
        const continuations = [...this.approvalContinuations.values()];
        for (const { session } of continuations) session.abortRun();
        await Promise.allSettled(continuations.map(({ done }) => done));
        await this.memory.settled();
        const close = (this.deps.storage as { close?: () => Promise<void> }).close;
        if (close) await close.call(this.deps.storage);
      })();
    }
    await this.disposePromise;
  }

  async goalSurfaceLease(_input: {
    identityId: string;
    request: AIGoalSurfaceLeaseRequest;
  }): Promise<AIGoalSurfaceLeaseResponse> {
    throw new AIExecutionError(
      'capability_unsupported',
      'Mastra snapshot recovery has been retired',
    );
  }

  async start(_input: {
    context: ExecutionContext;
    request: AIWorkflowStartClientRequest;
    runId?: string;
    external?: ExternalWorkflowInvocation;
  }): Promise<AIWorkflowRunView> {
    throw new AIExecutionError('capability_unsupported', 'Mastra execution has been retired');
  }

  async startDetached(_input: {
    context: ExecutionContext;
    request: AIWorkflowStartClientRequest;
    runId?: string;
    external?: ExternalWorkflowInvocation;
  }): Promise<AIWorkflowRunView> {
    throw new AIExecutionError('capability_unsupported', 'Mastra execution has been retired');
  }

  async resume(_input: {
    context: ExecutionContext;
    request: AIWorkflowResumeClientRequest;
    external?: ExternalWorkflowInvocation;
  }): Promise<AIWorkflowRunView> {
    throw new AIExecutionError(
      'capability_unsupported',
      'Mastra snapshot recovery has been retired',
    );
  }

  async resumeDetached(_input: {
    context: ExecutionContext;
    request: AIWorkflowResumeClientRequest;
    external?: ExternalWorkflowInvocation;
  }): Promise<AIWorkflowRunView> {
    throw new AIExecutionError(
      'capability_unsupported',
      'Mastra snapshot recovery has been retired',
    );
  }

  async recoverTask(
    _input: Parameters<MastraDurableWorkflowRuntime['recoverTask']>[0],
  ): Promise<AIWorkflowRunView> {
    throw new AIExecutionError(
      'capability_unsupported',
      'Mastra snapshot recovery has been retired',
    );
  }

  async get(_input: { identityId: string; runId: string }): Promise<AIWorkflowRunView | null> {
    throw new AIExecutionError(
      'capability_unsupported',
      'Mastra snapshot recovery has been retired',
    );
  }

  async list(_input: {
    identityId: string;
    conversationId?: string;
  }): Promise<readonly AIWorkflowRunView[]> {
    throw new AIExecutionError(
      'capability_unsupported',
      'Mastra snapshot recovery has been retired',
    );
  }

  async cancel(_input: { identityId: string; runId: string }): Promise<AIWorkflowRunView | null> {
    throw new AIExecutionError(
      'capability_unsupported',
      'Mastra snapshot recovery has been retired',
    );
  }

  async summarizeUsage(input: {
    identityId: string;
    conversationId?: string;
    runId?: string;
  }): Promise<AIUsageSummary> {
    if (!this.deps.usageReadPort) {
      return {
        executionCount: 0,
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
      };
    }
    return this.deps.usageReadPort.summarizeUsage(input);
  }

  async listMessages(_input: {
    identityId: string;
    conversationId: string;
  }): Promise<AssistantRuntimeHistoryView> {
    throw new AIExecutionError(
      'capability_unsupported',
      'Mastra conversation history has been retired',
    );
  }

  async deleteConversation(_input: {
    identityId: string;
    conversationId: string;
  }): Promise<boolean> {
    throw new AIExecutionError(
      'capability_unsupported',
      'Mastra conversation history has been retired',
    );
  }

  /**
   * Cancel only a run owned by the authenticated identity. A guessed runId can
   * never become an authorization primitive.
   */
  cancelRun(input: { identityId: string; runId: string }): boolean {
    const active = this.activeRuns.get(input.runId);
    if (active) return active.identityId === input.identityId && active.abort();
    const continuation = this.approvalContinuations.get(input.runId);
    if (
      !continuation ||
      continuation.session.identity.getResourceId() !== input.identityId ||
      continuation.session.identity.getOwnerId() !== input.identityId ||
      continuation.session.getCurrentRunId() !== input.runId
    )
      return false;
    continuation.session.abortRun();
    return true;
  }

  private async applySessionPolicy(
    session: Session,
    mode: AIChatPermissionMode = 'approval-required',
    requestContext?: RequestContext,
  ) {
    await applyMemoFlowSessionToolPolicy(session, mode, requestContext);
  }

  private async driveSuspensionResume(
    session: Session,
    conversationId: string,
    runId: string,
    resumingToolCallId: string,
    respond: () => boolean | Promise<boolean>,
  ): Promise<boolean> {
    const generation = session.run.bindingGeneration();
    let consumed = false;
    let nextSuspensionId: string | undefined;
    let finish!: (accepted: boolean) => void;
    const ended = new Promise<boolean>((resolve) => {
      finish = resolve;
    });
    const unsubscribe = session.subscribe((event) => {
      if (
        session.run.bindingGeneration() !== generation ||
        session.thread.getId() !== conversationId
      ) {
        finish(false);
        return;
      }
      if ('threadId' in event && event.threadId && event.threadId !== conversationId) return;
      // An armed approval gate pauses the subscription until another command.
      // The answer was consumed; its successor approval is now independently decidable.
      if (event.type === 'tool_end' && event.toolCallId === resumingToolCallId) consumed = true;
      if (consumed && event.type === 'tool_suspended') nextSuspensionId = event.toolCallId;
      if (consumed && event.type === 'tool_approval_required') {
        nextSuspensionId = event.toolCallId;
        finish(true);
      }
      // A new subscription may replay the original parked suspension before
      // delivering the resumed run. That replay is not this answer's boundary.
      if (
        event.type === 'agent_end' &&
        (event.reason === 'error' || event.reason === 'aborted' || consumed)
      )
        finish(event.reason !== 'error' && event.reason !== 'aborted');
    });
    try {
      // Suspension responses can themselves wait on a successor approval gate.
      // Its event is the boundary for this command; do not wait for that decision here.
      const responding = Promise.resolve()
        .then(respond)
        .then((accepted) => (accepted ? ended : false));
      const accepted = await Promise.race([responding, ended]);
      if (accepted && nextSuspensionId) {
        // The gate event precedes durable snapshot publication. A history refresh
        // must see the successor approval rather than the just-answered question.
        const deadline = Date.now() + 10000;
        while (true) {
          const suspended = await this.assistant.listSuspendedRuns({
            threadId: conversationId,
            resourceId: session.identity.getResourceId(),
          });
          if (
            session.run.bindingGeneration() !== generation ||
            session.thread.getId() !== conversationId
          )
            return false;
          if (
            suspended.runs.some(
              (run) =>
                run.runId === runId &&
                run.toolCalls.some((call) => call.toolCallId === nextSuspensionId),
            )
          )
            break;
          if (Date.now() >= deadline) throw new Error('Successor suspension was not persisted');
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
      }
      return accepted;
    } finally {
      unsubscribe();
    }
  }

  /** The command ends at a durable tool receipt; native continuation keeps its
   * existing successor-gate/snapshot boundary and remains owned until disposal. */
  private async driveApprovalResume(
    session: Session,
    input: Omit<AssistantApprovalReceipt, 'category' | 'risk'> & {
      identityId: string;
      conversationId: string;
    },
    respond: () => boolean | Promise<boolean>,
  ): Promise<boolean> {
    const category = memoFlowToolPolicy(input.toolName)?.category;
    if (category !== 'read' && category !== 'edit' && category !== 'execute')
      throw new Error('Unsupported approval category');
    let consumed = false;
    let responseFailed = false;
    let writes = Promise.resolve();
    let acknowledge!: (value: boolean) => void;
    let rejectAcknowledgement!: (cause: unknown) => void;
    const acknowledged = new Promise<boolean>((resolve, reject) => {
      acknowledge = resolve;
      rejectAcknowledgement = reject;
    });
    const generation = session.run.bindingGeneration();
    const unsubscribe = session.subscribe((event) => {
      if (
        session.run.bindingGeneration() !== generation ||
        session.thread.getId() !== input.conversationId
      )
        return;
      if ('threadId' in event && event.threadId && event.threadId !== input.conversationId) return;
      if (event.type === 'tool_end' && event.toolCallId === input.toolCallId && !consumed) {
        consumed = true;
        const { runId, toolCallId, toolName, decision } = input;
        writes = writes.then(() =>
          this.history.appendRuntimeRecord({
            identityId: input.identityId,
            conversationId: input.conversationId,
            approvalReceipt: {
              runId,
              toolCallId,
              toolName,
              decision,
              category,
              risk: 'high',
            },
            toolActivities: [
              {
                toolCallId,
                toolName,
                state:
                  decision === 'decline' || event.denied
                    ? 'denied'
                    : event.isError
                      ? 'failed'
                      : 'completed',
              },
            ],
          }),
        );
        writes.then(() => acknowledge(true), rejectAcknowledgement);
      }
      if (event.type === 'agent_end' && (event.reason === 'error' || event.reason === 'aborted')) {
        writes = writes.then(() =>
          this.history.appendRuntimeRecord({
            identityId: input.identityId,
            conversationId: input.conversationId,
            runOutcome: {
              runId: input.runId,
              status: event.reason === 'aborted' ? 'cancelled' : 'failed',
            },
          }),
        );
        // The completion path observes the same write; handle rejection immediately.
        writes.catch(rejectAcknowledgement);
      }
    });
    const done = this.driveSuspensionResume(
      session,
      input.conversationId,
      input.runId,
      input.toolCallId,
      async () => {
        try {
          return await respond();
        } catch (cause) {
          responseFailed = true;
          throw cause;
        }
      },
    )
      .then(async (accepted) => {
        await writes;
        // A later model failure cannot undo a decision consumed by the tool.
        return consumed || accepted;
      })
      .catch(async () => {
        logger.warn('Approval continuation boundary failed', {
          conversationId: input.conversationId,
          runId: input.runId,
        });
        await writes;
        if (responseFailed)
          await this.history.appendRuntimeRecord({
            identityId: input.identityId,
            conversationId: input.conversationId,
            runOutcome: { runId: input.runId, status: 'failed' },
          });
        // A snapshot read failure is not proof the native run failed.
        return consumed;
      })
      .finally(() => {
        unsubscribe();
        this.approvalContinuations.delete(input.runId);
      });
    this.approvalContinuations.set(input.runId, { session, done });
    return Promise.race([acknowledged, done]);
  }

  async listAskUserSuspensions(_input: {
    identityId: string;
    conversationId: string;
  }): Promise<readonly AssistantRuntimeAskUserSuspension[]> {
    throw new AIExecutionError(
      'capability_unsupported',
      'Mastra snapshot recovery has been retired',
    );
  }

  async cancelAskUserSuspension(_input: {
    context: ExecutionContext;
    command: import('@memoflow/ai-contracts').AssistantRuntimeToolAnswerCommand;
  }): Promise<boolean> {
    throw new AIExecutionError(
      'capability_unsupported',
      'Mastra snapshot recovery has been retired',
    );
  }

  async answerToolSuspension(_input: {
    context: ExecutionContext;
    command: import('@memoflow/ai-contracts').AssistantRuntimeToolAnswerCommand;
  }): Promise<boolean> {
    throw new AIExecutionError(
      'capability_unsupported',
      'Mastra snapshot recovery has been retired',
    );
  }

  async decideToolApproval(_input: {
    context: ExecutionContext;
    command: AssistantRuntimeApprovalCommand;
  }): Promise<boolean> {
    throw new AIExecutionError(
      'capability_unsupported',
      'Mastra snapshot recovery has been retired',
    );
  }

  async *dispatchMessage(
    _input: AssistantTurnInput,
  ): AsyncGenerator<AssistantRuntimeEvent, void, void> {
    throw new AIExecutionError('capability_unsupported', 'Mastra execution has been retired');
  }
}
