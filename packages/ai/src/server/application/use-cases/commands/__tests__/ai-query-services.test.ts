import { describe, expect, it, vi } from 'vitest';
import { type QueryAnalyticsReq } from '@memoflow/ai-contracts';

import type { IAIProviderConfigRepository } from '../../../../domain/repositories/i-ai-provider-config-repository';
import type {
  AIExecutionRecordInput,
  AnalyticsQueryContext,
  AnalyticsQueryInput,
  AnalyticsQueryResult,
  IAIExecutionRecordPort,
  IAnalyticsQueryPort,
  IAnalyticsReadPort,
} from '../../../ports';

import { QueryAIAnalyticsUseCase } from '../query-ai-analytics.use-case';
import { createAIProviderSecretVaultStub } from '../../../../../testing';

const secretVault = createAIProviderSecretVaultStub();

class StubProviderConfigRepository {
  constructor(
    private readonly providers: Array<{
      id: string;
      identityId: string;
      providerDefinitionId: string;
      baseUrl: string;
      defaultModel: string | null;
      isActive: boolean;
      isDefault?: boolean;
      name: string;
    }>,
  ) {}

  async findByIdForIdentity(identityId: string, id: string) {
    const provider = this.providers.find((item) => item.id === id) ?? null;
    if (!provider || provider.identityId !== identityId) {
      return null;
    }
    return { ...provider, credentialRef: 'credential_test' };
  }

  async findDefaultByIdentityId(identityId: string) {
    const provider =
      this.providers.find((item) => item.identityId === identityId && item.isDefault) ?? null;
    return provider ? { ...provider, credentialRef: 'credential_test' } : null;
  }

  async findByIdentityId(identityId: string) {
    return this.providers
      .filter((provider) => provider.identityId === identityId)
      .map((provider) => ({ ...provider, credentialRef: 'credential_test' }));
  }
}

class StubExecutionLogPort implements IAIExecutionRecordPort {
  public readonly record = vi.fn<(input: AIExecutionRecordInput) => Promise<void>>(async () => {});
}

class StubAnalyticsReadPort implements IAnalyticsReadPort {
  public readonly buildContext = vi.fn<
    (identityId: string, question: string) => Promise<AnalyticsQueryContext>
  >(async () => ({
    timeContext: { timeZone: 'UTC' as never, weekStartsOn: 1 },
    taskDashboard: {
      todayTasks: [],
      overdueTasks: [],
      upcomingTasks: [],
      highPriorityTasks: [],
      summary: { totalTasks: 0, completedToday: 0, overdue: 2, upcoming: 0, highPriority: 0 },
    },
    goals: [],
    goalSearchResults: [],
    ownerReads: {
      goal: { progress: { activeCount: 4, goals: [] } },
      task: { board: { todo: 0, inProgress: 0, done: 0, overdue: 2 } },
      schedule: { upcoming: [], conflictCount: 0 },
      notification: { unreadCount: 0 },
      activity: { recent: [] },
    },
    extra: {},
  }));
}

class StubAnalyticsQueryPort implements IAnalyticsQueryPort {
  public readonly query = vi.fn<(input: AnalyticsQueryInput) => Promise<AnalyticsQueryResult>>(
    async () => ({
      answer: 'Focus on the overdue tasks first.',
      highlights: ['activeGoals: 4', 'task.overdue: 2'],
      usage: {
        promptTokens: 18,
        completionTokens: 8,
        totalTokens: 26,
      },
    }),
  );
}

describe('AIAnalyticsQueryService', () => {
  it('builds controlled analytics context and delegates the answer generation', async () => {
    const readPort = new StubAnalyticsReadPort();
    const queryPort = new StubAnalyticsQueryPort();
    const executionRecordPort = new StubExecutionLogPort();
    const service = new QueryAIAnalyticsUseCase(
      new StubProviderConfigRepository([
        {
          id: 'provider-1',
          identityId: 'identity-1',
          providerDefinitionId: 'openai',
          baseUrl: 'https://api.openai.com/v1',
          defaultModel: 'gpt-4o-mini',
          isActive: true,
          isDefault: true,
          name: 'Main provider',
        },
      ]) as unknown as IAIProviderConfigRepository,
      readPort,
      queryPort,
      executionRecordPort,
      secretVault,
    );

    const result = await service.queryAnalytics(
      {
        query: 'What needs attention today?',
      } satisfies QueryAnalyticsReq,
      {
        requestId: 'req-knowledge-1',
        traceId: 'req-knowledge-1',
        startedAt: 1_700_000_000_000,
        source: 'system',
        identityId: 'identity-1',
      },
    );

    expect(readPort.buildContext).toHaveBeenCalledWith('identity-1', 'What needs attention today?');
    expect(queryPort.query).toHaveBeenCalledWith(
      expect.objectContaining({
        requestId: expect.any(String),
        providerConfig: expect.objectContaining({
          model: 'gpt-4o-mini',
        }),
      }),
    );
    expect(executionRecordPort.record).toHaveBeenCalledTimes(1);
    expect(executionRecordPort.record).toHaveBeenCalledWith(
      expect.objectContaining({
        operation: 'analytics.query',
        outcome: 'succeeded',
        providerConnectionId: 'provider-1',
        modelId: 'gpt-4o-mini',
        requestId: expect.any(String),
        costEstimate: expect.objectContaining({
          pricingModel: 'gpt-4o-mini',
          totalCostUsd: expect.any(Number),
        }),
      }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected ok');
    expect(result.data.highlights).toEqual(['activeGoals: 4', 'task.overdue: 2']);
    expect(result.data.providerId).toBe('provider-1');
    expect(result.data.tokenUsage.totalTokens).toBe(26);
  });
});

describe('External Agent query sidepaths', () => {
  it.each(['success', 'failure', 'empty', 'unconfigured'])(
    'routes analytics through offline executor: %s',
    async (outcome) => {
      const { OpenAICompatibleAnalyticsQueryAdapter } =
        await import('../../../../infrastructure/adapters/openai-compatible-analytics-query.adapter');
      const { OpenAICompatibleGateway } =
        await import('../../../../infrastructure/gateways/openai-compatible.gateway');
      const gateway = Object.create(OpenAICompatibleGateway.prototype);
      gateway.complete = vi.fn(() => {
        throw new Error('Legacy synthesis must not run');
      });
      const execute = vi.fn(async () => {
        if (outcome === 'failure') throw new Error('offline executor failed');
        return outcome === 'empty' ? '   ' : 'External answer';
      });
      const analytics = new OpenAICompatibleAnalyticsQueryAdapter(
        gateway,
        outcome === 'unconfigured' ? undefined : execute,
      );
      const base = {
        identityId: 'owner',
        execution: {
          kind: 'local_agent' as const,
          connectionId: 'selected-agent',
          modelId: 'chosen-model',
        },
        question: 'Question',
      };
      const analyzed = await analytics.query({
        ...base,
        providerConfig: {} as never,
        context: {} as never,
      });
      const expected =
        outcome === 'success' ? 'External answer' : 'Unable to synthesize an answer. Please retry.';
      expect(analyzed.answer).toBe(expected);
      expect(execute).toHaveBeenCalledTimes(outcome === 'unconfigured' ? 0 : 1);
      expect(gateway.complete).not.toHaveBeenCalled();
    },
  );
});
