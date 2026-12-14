import { describe, expect, it, vi } from 'vitest';
import { DeterministicKnowledgeIngestionAdapter } from './deterministic-knowledge-ingestion.adapter';
import { OpenAICompatibleKnowledgeQueryAdapter } from './openai-compatible-knowledge-query.adapter';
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
  it('indexes markdown deterministically without a provider call and retains CJK retrieval terms', async () => {
    const adapter = new DeterministicKnowledgeIngestionAdapter();
    const indexed = await adapter.indexNote({
      note: {
        identityId: 'identity-1',
        repositoryId: 'repo-1',
        knowledgeSpaceId: 'KnowledgeSpaceId_550e8400-e29b-41d4-a716-446655440011',
        knowledgeDocumentId: 'kdoc_550e8400-e29b-41d4-a716-446655440012',
        sourcePath: '知识/架构.md',
        sourceContentHash: 'source-hash',
        sourceVersion: 'commit-1',
        title: 'AI 架构设计',
        mimeType: 'text/markdown',
        content:
          '# 架构\n\nMemoFlow 使用 Mastra 作为唯一 Agent runtime。\n\n## 约束\n\n业务写入必须经过 application port。',
      },
    });
    expect(indexed.sourceContentHash).toBe('source-hash');
    expect(indexed.chunks).toHaveLength(1);
    expect(indexed.keywords.some((value) => value.includes('架构'))).toBe(true);
    expect(indexed.embedding.some((value) => value !== 0)).toBe(true);
  });

  it('answers knowledge queries from selected indexed chunks through the chosen BYOK model', async () => {
    const complete = vi.fn(async () => ({
      content: 'Mastra is the single runtime.',
      usage: { promptTokens: 10, completionTokens: 6, totalTokens: 16 },
    }));
    const execute = vi.fn(async () => 'Mastra is the single runtime.');
    const adapter = new OpenAICompatibleKnowledgeQueryAdapter(
      { complete } as unknown as OpenAICompatibleGateway,
      execute,
    );
    const result = await adapter.query({
      identityId: 'identity-1',
      execution: { kind: 'provider', providerConfig: { ...provider, provider: 'openai' } },
      question: 'What runtime is used?',
      indexedNotes: [
        {
          identityId: 'identity-1',
          repositoryId: 'repo-1',
          knowledgeSpaceId: 'KnowledgeSpaceId_550e8400-e29b-41d4-a716-446655440011',
          knowledgeDocumentId: 'kdoc_550e8400-e29b-41d4-a716-446655440012',
          sourcePath: 'architecture.md',
          sourceContentHash: 'hash',
          sourceVersion: 'commit-1',
          title: 'Architecture',
          mimeType: 'text/markdown',
          summary: 'Mastra is the single runtime.',
          keywords: ['mastra', 'runtime'],
          embedding: [],
          metadata: {},
          chunks: [
            {
              chunkIndex: 0,
              content: 'MemoFlow uses Mastra as the single Agent and Workflow runtime.',
              contentHash: 'chunk-hash',
              startOffset: 0,
              endOffset: 64,
              headingPath: ['Architecture'],
              keywords: ['mastra', 'runtime'],
              embedding: [],
            },
          ],
        },
      ],
      maxCitations: 3,
    });
    expect(result.answer).toContain('Mastra');
    expect(result.citations).toHaveLength(1);
    expect(result.citations[0]?.documentRef).toEqual({
      knowledgeSpaceId: 'KnowledgeSpaceId_550e8400-e29b-41d4-a716-446655440011',
      documentId: 'kdoc_550e8400-e29b-41d4-a716-446655440012',
    });
    expect(complete).toHaveBeenCalledWith(
      expect.objectContaining({
        model: provider.model,
        apiKey: provider.apiKey,
        baseUrl: provider.baseUrl,
      }),
    );
    expect(JSON.stringify(complete.mock.calls[0])).toContain('architecture.md');
    expect(result.usage.totalTokens).toBe(16);
    expect(execute).not.toHaveBeenCalled();
    complete.mockRejectedValueOnce(new Error('provider unavailable'));
    await expect(
      adapter.expand({
        identityId: 'identity-1',
        execution: { kind: 'provider', providerConfig: { ...provider, provider: 'openai' } },
        instruction: 'Expand',
        indexedNotes: [],
      }),
    ).rejects.toThrow('provider unavailable');
    expect(execute).not.toHaveBeenCalled();
  });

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
