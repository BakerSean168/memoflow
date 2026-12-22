import { describe, expect, it, vi } from 'vitest';
import { OpenAICompatibleAnalyticsQueryAdapter } from './openai-compatible-analytics-query.adapter';
import type { OpenAICompatibleGateway } from '../gateways/openai-compatible.gateway';

const provider = {
  providerId: 'provider-1',
  providerDefinitionId: 'openai' as const,
  baseUrl: 'https://example.test/v1',
  apiKey: 'secret',
  model: 'test-model',
};

describe('Mastra vNext native AI adapters', () => {
  it('synthesizes analytics JSON from an identity-scoped host snapshot', async () => {
    const complete = vi.fn(async () => ({
      content: JSON.stringify({ answer: 'Three tasks remain.', highlights: ['3 open tasks'] }),
      usage: { promptTokens: 8, completionTokens: 5, totalTokens: 13 },
    }));
    const execute = vi.fn(async () =>
      JSON.stringify({ answer: 'Three tasks remain.', highlights: ['3 open tasks'] }),
    );
    const adapter = new OpenAICompatibleAnalyticsQueryAdapter(
      { complete } as unknown as OpenAICompatibleGateway,
      execute,
    );
    const result = await adapter.query({
      identityId: 'identity-1',
      providerConfig: provider,
      question: 'What should I focus on?',
      context: {
        timeContext: { timeZone: 'Asia/Tokyo' as never, weekStartsOn: 1 },
        goals: [],
        goalSearchResults: [],
        extra: {},
        taskDashboard: {
          todayTasks: [],
          overdueTasks: [],
          upcomingTasks: [],
          highPriorityTasks: [],
          summary: { totalTasks: 3, completedToday: 0, overdue: 0, upcoming: 0, highPriority: 0 },
        },
        ownerReads: {
          goal: { progress: { activeCount: 0, goals: [] } },
          task: { board: { todo: 3, inProgress: 0, done: 0, overdue: 0 } },
          schedule: { upcoming: [], conflictCount: 0 },
          notification: { unreadCount: 0 },
          activity: { recent: [] },
        },
      },
    });
    expect(result.answer).toBe('Three tasks remain.');
    expect(result.highlights).toEqual(['3 open tasks']);
    expect(result.usage.totalTokens).toBe(0);
    expect(complete).not.toHaveBeenCalled();
    expect(execute).toHaveBeenCalledWith('identity-1', expect.stringContaining('ownerReads'));
  });
});
