import type { ExternalWorkflowInvocation } from './workflow-runtime.port';
import { AIExecutionError } from '../../../shared/ai-execution-error';
import type { AgentInstanceRegistry } from '../../application/agent-instance/agent-instance.registry';
import type { MastraCompositeStore } from '@mastra/core/storage';
import type {
  AIWorkflowResumeClientRequest,
  AIWorkflowRunView,
  AIWorkflowStartClientRequest,
  AIGoalSurfaceLeaseRequest,
  AIGoalSurfaceLeaseResponse,
} from '@memoflow/ai-contracts';
import type { ExecutionContext } from '@memoflow/transport-contracts';
import type { IGoalSurfaceLeaseRepository } from '../../application/ports/goal-surface-lease.port';
import type { IAIUsageReadPort } from '../../application/ports';
import type {
  createGoalCreateWorkflow,
  createTaskCreateWorkflow,
  createKnowledgeCaptureWorkflow,
} from '../workflows';
import type { AssistantHistoryService } from './assistant-history.service';
import type { AIWorkflowRuntimePort } from './workflow-runtime.port';

type DurableWorkflowDependencies = {
  readonly storage: Pick<MastraCompositeStore, 'getStore'>;
  readonly history: Pick<AssistantHistoryService, 'appendUserTurn'>;
  readonly agentRegistry?: Pick<AgentInstanceRegistry, 'assertTurnSelection'>;
  readonly usageReadPort?: IAIUsageReadPort;
  readonly goalSurfaceLeaseRepository?: IGoalSurfaceLeaseRepository;
  readonly goalCreateWorkflow: ReturnType<typeof createGoalCreateWorkflow>;
  readonly taskCreateWorkflow: ReturnType<typeof createTaskCreateWorkflow>;
  readonly knowledgeCaptureWorkflow: ReturnType<typeof createKnowledgeCaptureWorkflow>;
};

/**
 * Internal workflow operations over the facade's existing Mastra instances.
 * MastraAIRuntime owns composition and initializes dependencies before delegation.
 *
 * BYOA slice 6 retires Mastra execution: every entry point rejects at the
 * boundary before touching storage. The constructor and dependency shape stay
 * only until slice 7 deletes the runtime with its composition.
 */
export class MastraDurableWorkflowRuntime implements AIWorkflowRuntimePort {
  constructor(private readonly deps: DurableWorkflowDependencies) {}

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

  async recoverTask(_input: {
    context: ExecutionContext;
    runId: string;
    command?: AIWorkflowResumeClientRequest['command'];
    external: ExternalWorkflowInvocation;
  }): Promise<AIWorkflowRunView> {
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

  async goalSurfaceLease(_input: {
    identityId: string;
    request: AIGoalSurfaceLeaseRequest;
  }): Promise<AIGoalSurfaceLeaseResponse> {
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
}
