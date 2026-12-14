import { toAIPublicFailure } from '../../../../shared/ai-public-failure';
import { AIExecutionError } from '../../../../shared/ai-execution-error';
import type { Result } from '@memoflow/transport-contracts/result';
import { ok, error } from '@memoflow/transport-contracts/result';
import type { ExecutionContext } from '@memoflow/transport-contracts';
import type { ExpandKnowledgeReq, ExpandKnowledgeRes } from '@memoflow/ai-contracts';
import { createLogger } from '@memoflow/utils/logger';

import type { IAIProviderConfigRepository } from '../../../domain/repositories/i-ai-provider-config-repository';
import type {
  KnowledgeExpansionResult,
  IAIExecutionRecordPort,
  IAIProviderSecretVault,
  IKnowledgeQueryPort,
} from '../../ports';
import type { SyncRelevantKnowledgeUseCase } from './sync-relevant-knowledge.use-case';
import { classifyAIExecutionError, withAICostEstimate } from './ai-observability';
import {
  resolveKnowledgeExecution,
  type KnowledgeRegistry,
  type DefaultKnowledgeChoice,
} from './ai-provider-resolution';

const logger = createLogger('ExpandKnowledgeUseCase');

/**
 * 扩展知识内容
 */
export class ExpandKnowledgeUseCase {
  constructor(
    private readonly providerConfigRepository: IAIProviderConfigRepository,
    private readonly knowledgeIndexService: SyncRelevantKnowledgeUseCase,
    private readonly knowledgeQueryPort: IKnowledgeQueryPort,
    private readonly executionRecordPort?: IAIExecutionRecordPort,
    private readonly secretVault?: IAIProviderSecretVault,
    private readonly agentRegistry?: KnowledgeRegistry,
    private readonly defaultChoice?: DefaultKnowledgeChoice,
  ) {}

  async execute(
    request: ExpandKnowledgeReq,
    cx: ExecutionContext,
  ): Promise<Result<ExpandKnowledgeRes>> {
    const startedAt = Date.now();
    const requestId = cx.requestId;
    let providerMetadata: {
      providerConnectionId?: string;
      modelId?: string;
    } = {};

    try {
      const { providerId, execution } = await resolveKnowledgeExecution(
        cx.identityId,
        request,
        this.providerConfigRepository,
        this.secretVault,
        this.agentRegistry,
        this.defaultChoice,
      );
      providerMetadata = {
        providerConnectionId: execution.kind === 'provider' ? providerId : execution.connectionId,
        modelId: execution.kind === 'provider' ? execution.providerConfig.model : execution.modelId,
      };
      const retrievalQuery = [request.instruction, request.currentContent]
        .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
        .join('\n\n');
      const sync = await this.knowledgeIndexService.execute(
        retrievalQuery,
        request.maxResources ?? 8,
        cx,
        {
          requestId,
        },
      );

      const result: KnowledgeExpansionResult = await this.knowledgeQueryPort.expand({
        identityId: cx.identityId,
        execution,
        instruction: request.instruction,
        currentContent: request.currentContent,
        indexedNotes: sync.sync.indexedNotes,
        maxCitations: request.maxCitations ?? 4,
        requestId,
      });

      if (!result.expandedContent.trim())
        throw new AIExecutionError('structured_output', 'Empty knowledge response');
      const response: ExpandKnowledgeRes = {
        expandedContent: result.expandedContent,
        citations: result.citations,
        providerId,
        tokenUsage: result.usage,
        processingTimeMs: Date.now() - startedAt,
        matchedResourceCount: sync.resources.length,
      };

      await this.recordExecution({
        identityId: cx.identityId,
        operation: 'knowledge.expand',
        outcome: 'succeeded',
        requestId,
        ...providerMetadata,
        tokenUsage: response.tokenUsage,
        latencyMs: response.processingTimeMs,
      });
      return ok(response);
    } catch (err) {
      await this.recordExecution({
        identityId: cx.identityId,
        operation: 'knowledge.expand',
        outcome: 'failed',
        requestId,
        ...providerMetadata,
        errorCategory: classifyAIExecutionError(err),
        safeError: 'Knowledge expansion failed',
        latencyMs: Date.now() - startedAt,
      });
      logger.error('Knowledge expansion failed', {
        category: classifyAIExecutionError(err),
        identityId: cx.identityId,
        requestId,
      });
      const failure = toAIPublicFailure(err, {
        fallbackCode: 'INTERNAL_ERROR',
        fallbackMessage: 'Knowledge operation failed',
      });
      return error(failure.code, failure.message);
    }
  }

  private async recordExecution(
    input: Parameters<NonNullable<IAIExecutionRecordPort['record']>>[0],
  ): Promise<void> {
    if (!this.executionRecordPort) {
      return;
    }

    try {
      await this.executionRecordPort.record(withAICostEstimate(input));
    } catch (err) {
      logger.warn('Failed to record knowledge query execution log', {
        category: classifyAIExecutionError(err),
        identityId: input.identityId,
      });
    }
  }
}
