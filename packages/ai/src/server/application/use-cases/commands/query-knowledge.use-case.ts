import { toAIPublicFailure } from '../../../../shared/ai-public-failure';
import { AIExecutionError } from '../../../../shared/ai-execution-error';
import type { Result } from '@memoflow/transport-contracts/result';
import { ok, error } from '@memoflow/transport-contracts/result';
import type { ExecutionContext } from '@memoflow/transport-contracts';
import type { QueryKnowledgeReq, QueryKnowledgeRes } from '@memoflow/ai-contracts';
import { createLogger } from '@memoflow/utils/logger';

import type { IAIProviderConfigRepository } from '../../../domain/repositories/i-ai-provider-config-repository';
import type {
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

const logger = createLogger('QueryKnowledgeUseCase');

/**
 * 查询知识库
 */
export class QueryKnowledgeUseCase {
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
    request: QueryKnowledgeReq,
    cx: ExecutionContext,
  ): Promise<Result<QueryKnowledgeRes>> {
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
      const sync = await this.knowledgeIndexService.execute(
        request.query,
        request.maxResources ?? 8,
        cx,
        {
          requestId,
        },
      );

      if (sync.resources.length === 0) {
        const emptyResult: QueryKnowledgeRes = {
          answer: 'No relevant knowledge notes were found for this question.',
          citations: [],
          providerId,
          tokenUsage: {
            promptTokens: 0,
            completionTokens: 0,
            totalTokens: 0,
          },
          processingTimeMs: Date.now() - startedAt,
          matchedResourceCount: 0,
        };

        await this.recordExecution({
          identityId: cx.identityId,
          operation: 'knowledge.query',
          outcome: 'succeeded',
          requestId,
          ...providerMetadata,
          tokenUsage: emptyResult.tokenUsage,
          latencyMs: emptyResult.processingTimeMs,
        });
        return ok(emptyResult);
      }

      const result = await this.knowledgeQueryPort.query({
        identityId: cx.identityId,
        execution,
        question: request.query,
        indexedNotes: sync.sync.indexedNotes,
        maxCitations: 3,
        requestId,
      });

      if (!result.answer.trim())
        throw new AIExecutionError('structured_output', 'Empty knowledge response');
      const response: QueryKnowledgeRes = {
        answer: result.answer,
        citations: result.citations,
        providerId,
        tokenUsage: result.usage,
        processingTimeMs: Date.now() - startedAt,
        matchedResourceCount: sync.resources.length,
      };

      await this.recordExecution({
        identityId: cx.identityId,
        operation: 'knowledge.query',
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
        operation: 'knowledge.query',
        outcome: 'failed',
        requestId,
        ...providerMetadata,
        errorCategory: classifyAIExecutionError(err),
        safeError: 'Knowledge query failed',
        latencyMs: Date.now() - startedAt,
      });
      logger.error('Knowledge query failed', {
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
