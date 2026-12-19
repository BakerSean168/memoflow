import {
  type AIRuntimeUsageQueryClientRequest,
  type AIRuntimeUsageSummary,
} from '@memoflow/ai-contracts';
export interface RuntimeUsageClient {
  get(request: AIRuntimeUsageQueryClientRequest): Promise<AIRuntimeUsageSummary>;
}
