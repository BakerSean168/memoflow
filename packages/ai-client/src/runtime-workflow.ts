import {
  type AIGoalSurfaceLeaseRequest,
  type AIGoalSurfaceLeaseResponse,
  type AIWorkflowCancelClientRequest,
  type AIWorkflowGetClientRequest,
  type AIWorkflowListClientRequest,
  type AIWorkflowResumeClientRequest,
  type AIWorkflowRunView,
  type AIWorkflowStartClientRequest,
  type WorkspaceEvent,
} from '@memoflow/ai-contracts';
export type WorkspaceEventStreamOptions = {
  cursor?: string;
  signal: AbortSignal;
  onEvent: (event: WorkspaceEvent) => void | Promise<void>;
};
export interface WorkflowRuntimeClient {
  streamWorkspaceEvents?(options: WorkspaceEventStreamOptions): Promise<void>;
  start(request: AIWorkflowStartClientRequest): Promise<AIWorkflowRunView>;
  resume(request: AIWorkflowResumeClientRequest): Promise<AIWorkflowRunView>;
  get(request: AIWorkflowGetClientRequest): Promise<AIWorkflowRunView | null>;
  list(request?: AIWorkflowListClientRequest): Promise<readonly AIWorkflowRunView[]>;
  cancel(request: AIWorkflowCancelClientRequest): Promise<AIWorkflowRunView | null>;
  goalSurfaceLease(request: AIGoalSurfaceLeaseRequest): Promise<AIGoalSurfaceLeaseResponse>;
}
