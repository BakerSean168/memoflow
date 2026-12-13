import { AIExecutionError } from '../../../../../shared/ai-execution-error';
import { AgentRegistryError } from '../../../agent-instance/agent-instance.repository';
import {
  assertKnowledgeAgentSelection,
  resolveKnowledgeExecution,
} from '../ai-provider-resolution';
import { describe, expect, it, vi } from 'vitest';
import {
  type ExpandKnowledgeReq,
  type QueryAnalyticsReq,
  type QueryKnowledgeReq,
} from '@memoflow/ai-contracts';
import { KnowledgeDocumentRefSchema } from '@memoflow/repository-contracts';

import type { IAIProviderConfigRepository } from '../../../../domain/repositories/i-ai-provider-config-repository';
import type {
  AIExecutionRecordInput,
  AnalyticsQueryContext,
  AnalyticsQueryInput,
  AnalyticsQueryResult,
  IAIExecutionRecordPort,
  IAnalyticsQueryPort,
  IAnalyticsReadPort,
  IKnowledgeIndexRepository,
  IKnowledgeIngestionPort,
  IKnowledgeQueryPort,
  IKnowledgeSourcePort,
  KnowledgeIndexDiagnostics,
  KnowledgeExpansionInput,
  KnowledgeExpansionResult,
  KnowledgeIngestionInput,
  KnowledgeIndexedNote,
  KnowledgeQueryInput,
  KnowledgeQueryResult,
  KnowledgeSourceNote,
} from '../../../ports';

const SPACE_ID = 'KnowledgeSpaceId_550e8400-e29b-41d4-a716-446655440011';
const DOC_ID = 'kdoc_550e8400-e29b-41d4-a716-446655440012';
const DOCUMENT_REF = KnowledgeDocumentRefSchema.parse({
  knowledgeSpaceId: SPACE_ID,
  documentId: DOC_ID,
});
import { QueryAIAnalyticsUseCase } from '../query-ai-analytics.use-case';
import { SyncRelevantKnowledgeUseCase } from '../sync-relevant-knowledge.use-case';
import { SyncKnowledgeNotesUseCase } from '../sync-knowledge-notes.use-case';
import { ReindexAllKnowledgeUseCase } from '../reindex-all-knowledge.use-case';
import { QueryKnowledgeUseCase } from '../query-knowledge.use-case';
import { ExpandKnowledgeUseCase } from '../expand-knowledge.use-case';
import { ReindexKnowledgeUseCase } from '../reindex-knowledge.use-case';
import { SyncNoteByIdUseCase } from '../sync-note-by-id.use-case';
import {
  createAIModuleForTests,
  createAIProviderConfigRepositoryStub,
  createAIProviderConfigServerDTO,
  createAIProviderSecretVaultStub,
} from '../../../../../testing';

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

class StubKnowledgeSourcePort implements IKnowledgeSourcePort {
  public readonly getNoteById = vi.fn<
    (identityId: string, knowledgeDocumentId: string) => Promise<KnowledgeSourceNote | null>
  >(async (identityId, knowledgeDocumentId) => ({
    identityId,
    repositoryId: 'repo-1',
    knowledgeSpaceId: SPACE_ID,
    knowledgeDocumentId,
    sourcePath:
      knowledgeDocumentId === DOC_ID ? 'notes/python-ai.md' : `notes/${knowledgeDocumentId}.md`,
    sourceContentHash: 'hash-1',
    sourceVersion: 'commit-1',
    title: knowledgeDocumentId === DOC_ID ? 'Python AI' : knowledgeDocumentId,
    mimeType: 'text/markdown',
    content: 'Repository-backed answers are enabled.',
    metadata: {},
  }));

  public readonly listRelevantNotes = vi.fn<
    (identityId: string, query: string, limit: number) => Promise<KnowledgeSourceNote[]>
  >(async () => [
    {
      identityId: 'identity-1',
      repositoryId: 'repo-1',
      knowledgeSpaceId: SPACE_ID,
      knowledgeDocumentId: DOC_ID,
      sourcePath: 'notes/python-ai.md',
      sourceContentHash: 'hash-1',
      sourceVersion: 'commit-1',
      title: 'Python AI',
      mimeType: 'text/markdown',
      content: 'Repository-backed answers are enabled.',
      metadata: {},
    },
  ]);

  public readonly getNoteBySource = vi.fn(async () => null);
  public readonly withIndexWrite = vi.fn(async (_id: string | null, write: () => Promise<void>) =>
    write(),
  );
  public readonly readIndexSnapshot = vi.fn(async (identityId: string, limit: number) => ({
    repositoryId: 'repo-1',
    manifest: [
      { knowledgeSpaceId: SPACE_ID, knowledgeDocumentId: DOC_ID },
      { knowledgeSpaceId: SPACE_ID, knowledgeDocumentId: 'live-beyond-limit' },
    ],
    resources: await this.listIndexableNotes(identityId, limit),
  }));
  public readonly listIndexableNotes = vi.fn<
    (identityId: string, limit: number) => Promise<KnowledgeSourceNote[]>
  >(async (identityId, limit) => this.listRelevantNotes(identityId, '', limit));
}

class StubKnowledgeIngestionPort implements IKnowledgeIngestionPort {
  public readonly indexNote = vi.fn<
    (input: KnowledgeIngestionInput) => Promise<KnowledgeIndexedNote>
  >(async (input) => ({
    identityId: input.note.identityId,
    repositoryId: input.note.repositoryId,
    knowledgeSpaceId: input.note.knowledgeSpaceId,
    knowledgeDocumentId: input.note.knowledgeDocumentId ?? DOC_ID,
    sourcePath: input.note.sourcePath,
    sourceContentHash: input.note.sourceContentHash,
    sourceVersion: input.note.sourceVersion,
    title: input.note.title,
    mimeType: input.note.mimeType,
    summary: 'Repository-backed answers are enabled.',
    keywords: ['repository', 'answers'],
    embedding: [0.2, 0.8],
    chunks: [
      {
        chunkIndex: 0,
        content: input.note.content,
        contentHash: 'hash-1',
        startOffset: 0,
        endOffset: input.note.content.length,
        headingPath: ['Python AI'],
        keywords: ['repository', 'answers'],
        embedding: [0.2, 0.8],
      },
    ],
    metadata: input.note.metadata ?? {},
  }));
}

class StubKnowledgeQueryPort implements IKnowledgeQueryPort {
  public readonly expand = vi.fn<
    (input: KnowledgeExpansionInput) => Promise<KnowledgeExpansionResult>
  >(async () => ({
    expandedContent: '# Expanded Note\n\nGrounded answers should cite knowledge notes.',
    citations: [
      {
        documentRef: DOCUMENT_REF,
        sourcePath: 'notes/python-ai.md',
        title: 'Python AI',
        chunkIndex: 0,
        excerpt: 'Repository-backed answers are enabled.',
        score: 2,
      },
    ],
    usage: {
      promptTokens: 22,
      completionTokens: 14,
      totalTokens: 36,
    },
  }));

  public readonly query = vi.fn<(input: KnowledgeQueryInput) => Promise<KnowledgeQueryResult>>(
    async () => ({
      answer: 'The repository notes confirm that grounded answers are enabled.',
      citations: [
        {
          documentRef: DOCUMENT_REF,
          sourcePath: 'notes/python-ai.md',
          title: 'Python AI',
          chunkIndex: 0,
          excerpt: 'Repository-backed answers are enabled.',
          score: 2,
        },
      ],
      usage: {
        promptTokens: 20,
        completionTokens: 10,
        totalTokens: 30,
      },
    }),
  );
}

class StubKnowledgeIndexRepository implements IKnowledgeIndexRepository {
  public readonly getDiagnostics = vi.fn<() => Promise<KnowledgeIndexDiagnostics>>(async () => ({
    persistenceBackend: 'prisma-index-table',
    persistenceStatus: 'enabled',
    vectorRecallBackend: 'local-js-hybrid',
    vectorRecallStatus: 'unknown',
    vectorRecallReason: 'Vector availability has not been probed in this test stub.',
  }));

  public readonly listDocumentRefs = vi.fn<
    () => Promise<Array<{ knowledgeSpaceId: string; knowledgeDocumentId: string }>>
  >(async () => []);
  public readonly findByDocumentRefs = vi.fn<
    (
      identityId: string,
      documentRefs: Array<{ knowledgeSpaceId: string; knowledgeDocumentId: string }>,
    ) => Promise<KnowledgeIndexedNote[]>
  >(async () => []);

  public readonly findRelevantNotes = vi.fn<
    (identityId: string, query: string, limit: number) => Promise<KnowledgeIndexedNote[]>
  >(async () => []);

  public readonly upsert = vi.fn<(resource: KnowledgeIndexedNote) => Promise<void>>(async () => {});

  public readonly markRequested = vi.fn<
    (
      identityId: string,
      documentRefs: Array<{ knowledgeSpaceId: string; knowledgeDocumentId: string }>,
      requestedAt: number,
    ) => Promise<void>
  >(async () => {});

  public readonly markFailed = vi.fn(async () => {});
  public readonly removeByDocumentRef = vi.fn(async () => {});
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

describe('SyncKnowledgeNotesUseCase', () => {
  it('records an indexing failure in the AI index without writing Repository projection status', async () => {
    const resource = (await new StubKnowledgeSourcePort().listIndexableNotes('identity-1', 1))[0]!;
    const knowledgeIndexRepository = new StubKnowledgeIndexRepository();
    const ingestionPort = new StubKnowledgeIngestionPort();
    ingestionPort.indexNote.mockRejectedValueOnce(new Error('embedding provider unavailable'));
    const service = new SyncKnowledgeNotesUseCase(
      new StubKnowledgeSourcePort(),
      knowledgeIndexRepository,
      ingestionPort,
      new StubExecutionLogPort(),
    );

    const result = await service.execute([resource], { identityId: 'identity-1' });

    expect(result).toEqual(
      expect.objectContaining({
        indexedCount: 0,
        failedCount: 1,
        results: [
          expect.objectContaining({
            knowledgeDocumentId: resource.knowledgeDocumentId,
            status: 'failed',
            error: 'embedding provider unavailable',
          }),
        ],
      }),
    );
    expect(knowledgeIndexRepository.upsert).not.toHaveBeenCalled();
    expect(knowledgeIndexRepository.markFailed).toHaveBeenCalledWith(
      expect.objectContaining({
        knowledgeDocumentId: resource.knowledgeDocumentId,
        error: 'embedding provider unavailable',
      }),
    );
    expect(knowledgeIndexRepository.markRequested).toHaveBeenCalledWith(
      'identity-1',
      [{ knowledgeSpaceId: SPACE_ID, knowledgeDocumentId: DOC_ID }],
      expect.any(Number),
    );
  });

  it('excludes the stale cached index when re-indexing changed content fails', async () => {
    const resource = (await new StubKnowledgeSourcePort().listIndexableNotes('identity-1', 1))[0]!;
    const knowledgeIndexRepository = new StubKnowledgeIndexRepository();
    knowledgeIndexRepository.findByDocumentRefs.mockResolvedValueOnce([
      {
        identityId: 'identity-1',
        repositoryId: 'repo-1',
        knowledgeSpaceId: SPACE_ID,
        knowledgeDocumentId: DOC_ID,
        sourcePath: resource.sourcePath,
        sourceContentHash: 'hash-old',
        sourceVersion: 'commit-0',
        title: 'Python AI',
        mimeType: 'text/markdown',
        summary: 'stale',
        keywords: [],
        embedding: [],
        chunks: [],
        metadata: {},
      },
    ]);
    const ingestionPort = new StubKnowledgeIngestionPort();
    ingestionPort.indexNote.mockRejectedValueOnce(new Error('embedding provider unavailable'));
    const service = new SyncKnowledgeNotesUseCase(
      new StubKnowledgeSourcePort(),
      knowledgeIndexRepository,
      ingestionPort,
      new StubExecutionLogPort(),
    );

    const result = await service.execute([resource], { identityId: 'identity-1' });

    expect(result.indexedNotes).toEqual([]);
    expect(result).toMatchObject({ indexedCount: 0, reusedCount: 0, failedCount: 1 });
  });

  it('refreshes the indexed source path on content-hash reuse', async () => {
    const resource = (await new StubKnowledgeSourcePort().listIndexableNotes('identity-1', 1))[0]!;
    const knowledgeIndexRepository = new StubKnowledgeIndexRepository();
    knowledgeIndexRepository.findByDocumentRefs.mockResolvedValueOnce([
      {
        identityId: 'identity-1',
        repositoryId: 'repo-1',
        knowledgeSpaceId: SPACE_ID,
        knowledgeDocumentId: DOC_ID,
        sourcePath: 'notes/old-name.md',
        sourceContentHash: 'hash-1',
        sourceVersion: 'commit-0',
        title: 'Python AI',
        mimeType: 'text/markdown',
        summary: 'cached',
        keywords: [],
        embedding: [],
        chunks: [],
        metadata: {},
      },
    ]);
    const service = new SyncKnowledgeNotesUseCase(
      new StubKnowledgeSourcePort(),
      knowledgeIndexRepository,
      new StubKnowledgeIngestionPort(),
      new StubExecutionLogPort(),
    );

    resource.sourcePath = 'notes/new-name.md';
    const result = await service.execute([resource], { identityId: 'identity-1' });

    expect(result).toMatchObject({ indexedCount: 0, reusedCount: 1, failedCount: 0 });
    expect(knowledgeIndexRepository.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        knowledgeSpaceId: SPACE_ID,
        knowledgeDocumentId: DOC_ID,
        sourcePath: 'notes/new-name.md',
      }),
    );
  });
});

describe('AIKnowledgeQueryService', () => {
  it('reads resources, indexes them, and queries through the knowledge execution ports', async () => {
    const sourcePort = new StubKnowledgeSourcePort();
    const knowledgeIndexRepository = new StubKnowledgeIndexRepository();
    const ingestionPort = new StubKnowledgeIngestionPort();
    const queryPort = new StubKnowledgeQueryPort();
    const executionRecordPort = new StubExecutionLogPort();
    const syncRelevant = new SyncRelevantKnowledgeUseCase(
      sourcePort,
      knowledgeIndexRepository,
      ingestionPort,
      executionRecordPort,
    );
    const service = new QueryKnowledgeUseCase(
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
      syncRelevant,
      queryPort,
      executionRecordPort,
      secretVault,
    );

    const result = await service.execute(
      {
        query: 'How does knowledge grounding work?',
      } satisfies QueryKnowledgeReq,
      {
        requestId: 'req-knowledge-1',
        traceId: 'req-knowledge-1',
        startedAt: 1_700_000_000_000,
        source: 'system',
        identityId: 'identity-1',
      },
    );

    expect(sourcePort.listRelevantNotes).toHaveBeenCalledWith(
      'identity-1',
      'How does knowledge grounding work?',
      32,
    );
    expect(ingestionPort.indexNote).toHaveBeenCalledTimes(1);
    expect(ingestionPort.indexNote.mock.calls[0]?.[0]).not.toHaveProperty('providerConfig');
    expect(knowledgeIndexRepository.upsert).toHaveBeenCalledTimes(1);
    expect(queryPort.query).toHaveBeenCalledTimes(1);
    expect(executionRecordPort.record).toHaveBeenCalledTimes(2);
    expect(queryPort.query).toHaveBeenCalledWith(
      expect.objectContaining({
        requestId: expect.any(String),
        execution: {
          kind: 'provider',
          providerConfig: expect.objectContaining({ model: 'gpt-4o-mini' }),
        },
      }),
    );
    for (const [call] of executionRecordPort.record.mock.calls) {
      expect(call).toEqual(
        expect.objectContaining({
          requestId: expect.any(String),
        }),
      );
    }
    expect(executionRecordPort.record.mock.calls[1]?.[0]).toEqual(
      expect.objectContaining({
        costEstimate: expect.objectContaining({
          pricingModel: 'gpt-4o-mini',
          totalCostUsd: expect.any(Number),
        }),
      }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected ok');
    expect(result.data.answer).toContain('grounded');
    expect(result.data.citations[0]?.sourcePath).toBe('notes/python-ai.md');
    expect(result.data.providerId).toBe('provider-1');
    expect(result.data.matchedResourceCount).toBe(1);
  });

  it('backs off to broader indexable resources when lexical prefilter recall is too narrow', async () => {
    const sourcePort = new StubKnowledgeSourcePort();
    sourcePort.listRelevantNotes.mockResolvedValueOnce([]);
    sourcePort.listIndexableNotes.mockResolvedValueOnce([
      {
        identityId: 'identity-1',
        repositoryId: 'repo-1',
        knowledgeSpaceId: SPACE_ID,
        knowledgeDocumentId: DOC_ID,
        sourcePath: 'notes/repository-grounding.md',
        sourceContentHash: 'hash-1',
        sourceVersion: 'commit-1',
        title: 'Repository Grounding',
        mimeType: 'text/markdown',
        content: 'Grounded answers cite knowledge notes after retrieval.',
        metadata: {},
      },
    ]);
    const knowledgeIndexRepository = new StubKnowledgeIndexRepository();
    const ingestionPort = new StubKnowledgeIngestionPort();
    const queryPort = new StubKnowledgeQueryPort();
    const executionRecordPort = new StubExecutionLogPort();
    const syncRelevant = new SyncRelevantKnowledgeUseCase(
      sourcePort,
      knowledgeIndexRepository,
      ingestionPort,
      executionRecordPort,
    );
    const service = new QueryKnowledgeUseCase(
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
      syncRelevant,
      queryPort,
      executionRecordPort,
      secretVault,
    );

    const result = await service.execute(
      {
        query: 'How does grounding from repos cite sources?',
      } satisfies QueryKnowledgeReq,
      {
        requestId: 'req-knowledge-1',
        traceId: 'req-knowledge-1',
        startedAt: 1_700_000_000_000,
        source: 'system',
        identityId: 'identity-1',
      },
    );

    expect(sourcePort.listRelevantNotes).toHaveBeenCalledWith(
      'identity-1',
      'How does grounding from repos cite sources?',
      32,
    );
    expect(sourcePort.listIndexableNotes).toHaveBeenCalledWith('identity-1', 32);
    expect(queryPort.query).toHaveBeenCalledTimes(1);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected ok');
    expect(result.data.answer).toContain('grounded');
  });

  it('prefers indexed retrieval-layer candidates before falling back to raw repository lexical search', async () => {
    const sourcePort = new StubKnowledgeSourcePort();
    const knowledgeIndexRepository = new StubKnowledgeIndexRepository();
    knowledgeIndexRepository.findRelevantNotes.mockResolvedValueOnce(
      Array.from({ length: 6 }, (_, index) => ({
        identityId: 'identity-1',
        repositoryId: 'repo-1',
        knowledgeSpaceId: SPACE_ID,
        knowledgeDocumentId: `kdoc_550e8400-e29b-41d4-a716-4466554400${index + 20}`,
        sourcePath: `notes/resource-${index + 1}.md`,
        title: `Indexed Resource ${index + 1}`,
        mimeType: 'text/markdown',
        sourceContentHash: `hash-${index + 1}`,
        summary: 'Indexed repository grounding guidance.',
        keywords: ['grounding', 'citation'],
        embedding: [0.2, 0.8],
        chunks: [],
        metadata: {},
      })),
    );
    const ingestionPort = new StubKnowledgeIngestionPort();
    const queryPort = new StubKnowledgeQueryPort();
    const executionRecordPort = new StubExecutionLogPort();
    const syncRelevant = new SyncRelevantKnowledgeUseCase(
      sourcePort,
      knowledgeIndexRepository,
      ingestionPort,
      executionRecordPort,
    );
    const service = new QueryKnowledgeUseCase(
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
      syncRelevant,
      queryPort,
      executionRecordPort,
      secretVault,
    );

    await service.execute(
      {
        query: 'How does repository grounding work?',
      } satisfies QueryKnowledgeReq,
      {
        requestId: 'req-knowledge-1',
        traceId: 'req-knowledge-1',
        startedAt: 1_700_000_000_000,
        source: 'system',
        identityId: 'identity-1',
      },
    );

    expect(knowledgeIndexRepository.findRelevantNotes).toHaveBeenCalledWith(
      'identity-1',
      'How does repository grounding work?',
      32,
    );
    expect(sourcePort.getNoteById).toHaveBeenCalledTimes(6);
    expect(sourcePort.getNoteById).toHaveBeenCalledWith('identity-1', expect.any(String), SPACE_ID);
    expect(sourcePort.listRelevantNotes).not.toHaveBeenCalled();
    expect(sourcePort.listIndexableNotes).not.toHaveBeenCalled();
  });

  it('expands knowledge drafts through the shared retrieval execution port', async () => {
    const sourcePort = new StubKnowledgeSourcePort();
    const knowledgeIndexRepository = new StubKnowledgeIndexRepository();
    const ingestionPort = new StubKnowledgeIngestionPort();
    const queryPort = new StubKnowledgeQueryPort();
    const executionRecordPort = new StubExecutionLogPort();
    const syncRelevant = new SyncRelevantKnowledgeUseCase(
      sourcePort,
      knowledgeIndexRepository,
      ingestionPort,
      executionRecordPort,
    );
    const service = new ExpandKnowledgeUseCase(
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
      syncRelevant,
      queryPort,
      executionRecordPort,
      secretVault,
    );

    const result = await service.execute(
      {
        instruction: 'Expand this note with citation guidance.',
        currentContent: '# Repository Grounding',
      } satisfies ExpandKnowledgeReq,
      {
        requestId: 'req-knowledge-1',
        traceId: 'req-knowledge-1',
        startedAt: 1_700_000_000_000,
        source: 'system',
        identityId: 'identity-1',
      },
    );

    expect(queryPort.expand).toHaveBeenCalledWith(
      expect.objectContaining({
        requestId: expect.any(String),
        instruction: 'Expand this note with citation guidance.',
        currentContent: '# Repository Grounding',
        execution: {
          kind: 'provider',
          providerConfig: expect.objectContaining({ model: 'gpt-4o-mini' }),
        },
      }),
    );
    expect(ingestionPort.indexNote.mock.calls[0]?.[0]).not.toHaveProperty('providerConfig');
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected ok');
    expect(result.data.expandedContent).toContain('Grounded answers');
    expect(result.data.citations[0]?.sourcePath).toBe('notes/python-ai.md');
    expect(result.data.providerId).toBe('provider-1');
    expect(result.data.matchedResourceCount).toBe(1);
  });

  it('rebuilds a bounded index without a provider and retires only confirmed missing references', async () => {
    const sourcePort = new StubKnowledgeSourcePort();
    const knowledgeIndexRepository = new StubKnowledgeIndexRepository();
    const ingestionPort = new StubKnowledgeIngestionPort();
    const executionRecordPort = new StubExecutionLogPort();
    const reindexAll = new ReindexAllKnowledgeUseCase(
      sourcePort,
      knowledgeIndexRepository,
      ingestionPort,
      executionRecordPort,
    );
    const service = new ReindexKnowledgeUseCase(
      reindexAll,
      new SyncNoteByIdUseCase(
        sourcePort,
        knowledgeIndexRepository,
        ingestionPort,
        executionRecordPort,
      ),
    );

    const removed = { knowledgeSpaceId: 'old-space', knowledgeDocumentId: DOC_ID };
    knowledgeIndexRepository.listDocumentRefs.mockResolvedValue([
      removed,
      { knowledgeSpaceId: SPACE_ID, knowledgeDocumentId: DOC_ID },
      { knowledgeSpaceId: SPACE_ID, knowledgeDocumentId: 'live-beyond-limit' },
    ]);
    const result = await service.execute({ force: true, limit: 1 }, {
      identityId: 'identity-1',
    } as never);
    expect(result.ok).toBe(true);
    expect(knowledgeIndexRepository.removeByDocumentRef).toHaveBeenCalledExactlyOnceWith(
      'identity-1',
      removed,
    );
    expect(sourcePort.readIndexSnapshot).toHaveBeenCalledExactlyOnceWith('identity-1', 1);
    expect(sourcePort.getNoteById).not.toHaveBeenCalled();
    expect(ingestionPort.indexNote.mock.calls[0]?.[0]).not.toHaveProperty('providerConfig');
  });

  it.each(['detach', 'switch'])(
    'does not repopulate the previous binding after %s during ingestion',
    async (change) => {
      const source = new StubKnowledgeSourcePort();
      let active: string | null = 'repo-1';
      source.withIndexWrite.mockImplementation(async (repositoryId, write) => {
        if (repositoryId !== active) throw new Error('Binding changed');
        return write();
      });
      const index = new StubKnowledgeIndexRepository();
      const ingestion = new StubKnowledgeIngestionPort();
      let started!: () => void;
      let resume!: () => void;
      const entered = new Promise<void>((resolve) => {
        started = resolve;
      });
      const pause = new Promise<void>((resolve) => {
        resume = resolve;
      });
      ingestion.indexNote.mockImplementationOnce(async (input) => {
        started();
        await pause;
        return new StubKnowledgeIngestionPort().indexNote(input);
      });
      const rebuild = new ReindexAllKnowledgeUseCase(source, index, ingestion).execute({
        identityId: 'identity-1',
      } as never);
      await entered;
      active = change === 'detach' ? null : 'repo-2';
      resume();
      await expect(rebuild).rejects.toThrow('Binding changed');
      expect(index.upsert).not.toHaveBeenCalled();
      expect(index.markFailed).not.toHaveBeenCalled();
      expect(index.markRequested).not.toHaveBeenCalled();
    },
  );

  it('reindexes only the requested saved note and returns its authoritative index result', async () => {
    const sourcePort = new StubKnowledgeSourcePort();
    const knowledgeIndexRepository = new StubKnowledgeIndexRepository();
    const ingestionPort = new StubKnowledgeIngestionPort();
    const executionRecordPort = new StubExecutionLogPort();
    const reindexAll = new ReindexAllKnowledgeUseCase(
      sourcePort,
      knowledgeIndexRepository,
      ingestionPort,
      executionRecordPort,
    );
    const syncById = new SyncNoteByIdUseCase(
      sourcePort,
      knowledgeIndexRepository,
      ingestionPort,
      executionRecordPort,
    );
    const service = new ReindexKnowledgeUseCase(reindexAll, syncById);

    const result = await service.execute(
      { knowledgeDocumentIds: [DOC_ID], force: false },
      {
        requestId: 'req-knowledge-1',
        traceId: 'req-knowledge-1',
        startedAt: 1_700_000_000_000,
        source: 'system',
        identityId: 'identity-1',
      },
    );

    expect(sourcePort.getNoteById).toHaveBeenCalledWith('identity-1', DOC_ID);
    expect(sourcePort.listIndexableNotes).not.toHaveBeenCalled();
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected ok');
    expect(result.data.results).toEqual([
      expect.objectContaining({ knowledgeDocumentId: DOC_ID, status: 'indexed' }),
    ]);
  });

  it('indexes a requested saved note without requiring a configured chat provider', async () => {
    const sourcePort = new StubKnowledgeSourcePort();
    const knowledgeIndexRepository = new StubKnowledgeIndexRepository();
    const ingestionPort = new StubKnowledgeIngestionPort();
    const executionRecordPort = new StubExecutionLogPort();
    const service = new ReindexKnowledgeUseCase(
      new ReindexAllKnowledgeUseCase(
        sourcePort,
        knowledgeIndexRepository,
        ingestionPort,
        executionRecordPort,
      ),
      new SyncNoteByIdUseCase(
        sourcePort,
        knowledgeIndexRepository,
        ingestionPort,
        executionRecordPort,
      ),
    );

    const result = await service.execute(
      { knowledgeDocumentIds: [DOC_ID] },
      {
        requestId: 'req-knowledge-1',
        traceId: 'req-knowledge-1',
        startedAt: 1_700_000_000_000,
        source: 'system',
        identityId: 'identity-1',
      },
    );

    expect(result.ok).toBe(true);
    expect(ingestionPort.indexNote.mock.calls[0]?.[0]).not.toHaveProperty('providerConfig');
  });
});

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

describe('AI knowledge auto-index runtime', () => {
  it('reindexes a single note by document id through the assembled module', async () => {
    const sourcePort = new StubKnowledgeSourcePort();
    const aiModule = createAIModuleForTests({
      knowledgeSourcePort: sourcePort,
      knowledgeIndexRepository: new StubKnowledgeIndexRepository(),
      knowledgeIngestionPort: new StubKnowledgeIngestionPort(),
      knowledgeQueryPort: new StubKnowledgeQueryPort(),
    });

    const result = await aiModule.knowledge.reindexKnowledge(
      { knowledgeDocumentIds: [DOC_ID] },
      { identityId: 'identity-1' },
    );

    expect(sourcePort.getNoteById).toHaveBeenCalledWith('identity-1', DOC_ID);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected ok');
    expect(result.data.results).toEqual([
      expect.objectContaining({ knowledgeDocumentId: DOC_ID, status: 'indexed' }),
    ]);
  });

  it('exposes knowledge index diagnostics through AI capabilities', async () => {
    const knowledgeIndexRepository = new StubKnowledgeIndexRepository();
    knowledgeIndexRepository.getDiagnostics.mockResolvedValueOnce({
      persistenceBackend: 'prisma-index-table',
      persistenceStatus: 'enabled',
      vectorRecallBackend: 'pgvector-ivfflat',
      vectorRecallStatus: 'enabled',
    });

    const aiModule = createAIModuleForTests({
      knowledgeSourcePort: new StubKnowledgeSourcePort(),
      knowledgeIndexRepository,
      knowledgeIngestionPort: new StubKnowledgeIngestionPort(),
      knowledgeQueryPort: new StubKnowledgeQueryPort(),
    });

    const capabilities = await aiModule.providerManagement.getCapabilities();
    expect(capabilities.ok).toBe(true);
    if (!capabilities.ok) throw new Error('expected ok');
    expect(capabilities.data).toEqual(
      expect.objectContaining({
        supportsKnowledgeQuery: true,
        knowledgeIndexDiagnostics: {
          persistenceBackend: 'prisma-index-table',
          persistenceStatus: 'enabled',
          vectorRecallBackend: 'pgvector-ivfflat',
          vectorRecallStatus: 'enabled',
        },
      }),
    );
  });
});

describe('Knowledge Agent selection authority', () => {
  it('rejects an unbound Agent before reading provider credentials or querying notes', async () => {
    const providers = createAIProviderConfigRepositoryStub();
    const vault = createAIProviderSecretVaultStub();
    const queryPort = new StubKnowledgeQueryPort();
    const sync = new SyncRelevantKnowledgeUseCase(
      new StubKnowledgeSourcePort(),
      new StubKnowledgeIndexRepository(),
      new StubKnowledgeIngestionPort(),
    );
    const assertModelBinding = vi.fn(async () => {
      throw new AgentRegistryError('AI_CONFIGURATION_REQUIRED');
    });
    const assertTurnSelection = vi.fn(async () => {
      throw new AgentRegistryError('AI_CONFIGURATION_REQUIRED');
    });
    const service = new QueryKnowledgeUseCase(providers, sync, queryPort, undefined, vault, {
      list: vi.fn().mockResolvedValue({
        instances: [
          { instanceId: 'mastra-work', driver: 'codex', enabled: true, legacyConnectionId: 'p' },
        ],
      }),
      assertModelBinding,
      assertTurnSelection,
    });
    const resolve = vi.spyOn(vault, 'resolve');
    const result = await service.execute(
      {
        query: 'Find notes',
        providerId: 'p' as never,
        modelId: 'selected-model',
        agentInstanceId: 'mastra-work',
        conversationId: 'chat',
      },
      { identityId: 'owner' },
    );
    expect(result).toMatchObject({ ok: false, error: { code: 'AI_CONFIGURATION_REQUIRED' } });
    expect(assertTurnSelection).toHaveBeenCalledWith({
      owner: 'owner',
      conversationId: 'chat',
      agentInstanceId: 'mastra-work',
      providerId: 'p',
      modelId: 'selected-model',
    });
    expect(resolve).not.toHaveBeenCalled();
  });
});

it('preserves unknown Registry failures for the existing Knowledge failure boundary', async () => {
  const cause = new Error('storage unavailable');
  await expect(
    assertKnowledgeAgentSelection(
      { assertModelBinding: vi.fn().mockRejectedValue(cause), assertTurnSelection: vi.fn() },
      'owner',
      { agentInstanceId: 'mastra', providerId: 'p', modelId: 'm' },
    ),
  ).rejects.toBe(cause);
});

it.each([QueryKnowledgeUseCase, ExpandKnowledgeUseCase])(
  'accepts Agent-bound Knowledge requests with production assembly (%s)',
  async (Service) => {
    // Regression (audit round 6, finding 09): ai.module.ts constructs both
    // use cases with the Agent Registry as the last dependency. A request
    // carrying agentInstanceId must pass selection validation through the
    // Registry alone instead of failing on a missing policy dependency.
    const providers = new StubProviderConfigRepository([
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
    ]) as unknown as IAIProviderConfigRepository;
    const vault = createAIProviderSecretVaultStub();
    const source = new StubKnowledgeSourcePort();
    const queryPort = new StubKnowledgeQueryPort();
    const sync = new SyncRelevantKnowledgeUseCase(
      source,
      new StubKnowledgeIndexRepository(),
      new StubKnowledgeIngestionPort(),
    );
    const assertModelBinding = vi.fn(async () => {});
    const resolve = vi.spyOn(vault, 'resolve');
    const service = new Service(providers, sync, queryPort, undefined, vault, {
      list: vi.fn().mockResolvedValue({
        instances: [
          {
            instanceId: 'agent-1',
            driver: 'codex',
            enabled: true,
            legacyConnectionId: 'provider-1',
          },
        ],
      }),
      assertModelBinding,
      assertTurnSelection: vi.fn(),
    });
    const result = await service.execute(
      {
        query: 'Find notes',
        instruction: 'Expand notes',
        agentInstanceId: 'agent-1',
        providerId: 'provider-1' as never,
        modelId: 'gpt-4o-mini',
      },
      { identityId: 'identity-1' },
    );
    expect(result.ok).toBe(true);
    expect(resolve).not.toHaveBeenCalled();
    expect(
      (queryPort.query.mock.calls[0] ?? queryPort.expand.mock.calls[0])?.[0].execution,
    ).toEqual({ kind: 'local_agent', connectionId: 'provider-1', modelId: 'gpt-4o-mini' });
    expect(assertModelBinding).toHaveBeenCalledWith(
      'identity-1',
      'agent-1',
      'provider-1',
      'gpt-4o-mini',
    );
  },
);

it.each([
  ['codex', 'wrong-connection', 'AI_CONFIGURATION_REQUIRED'],
  ['claude', 'chosen-connection', 'AI_CAPABILITY_UNSUPPORTED'],
])(
  'never substitutes a BYOK provider for an unavailable native selection: %s',
  async (driver, providerId, code) => {
    const vault = createAIProviderSecretVaultStub();
    const resolve = vi.spyOn(vault, 'resolve');
    const registry = {
      list: vi.fn().mockResolvedValue({
        instances: [
          {
            instanceId: 'chosen',
            enabled: true,
            driver,
            legacyConnectionId: 'chosen-connection',
          },
        ],
      }),
      assertTurnSelection: vi.fn(),
      assertModelBinding: vi.fn(),
    };
    const providers = new StubProviderConfigRepository([]);
    const query = new QueryKnowledgeUseCase(
      providers as never,
      {} as never,
      new StubKnowledgeQueryPort(),
      undefined,
      vault,
      registry,
    );
    const result = await query.execute(
      {
        query: 'Which notes?',
        agentInstanceId: 'chosen',
        modelId: 'model',
        providerId,
        conversationId: 'chat',
      },
      { identityId: 'owner' } as never,
    );
    expect(result).toMatchObject({ ok: false, error: { code } });
    expect(resolve).not.toHaveBeenCalled();
    expect(registry.assertTurnSelection).not.toHaveBeenCalled();
  },
);

it('resolves the selected provider and model without consulting an unrelated local default', async () => {
  const providers = new StubProviderConfigRepository([
    {
      id: 'selected-provider',
      identityId: 'identity-1',
      providerDefinitionId: 'openai',
      baseUrl: 'https://example.test/v1',
      isActive: true,
      name: 'Chosen provider',
      defaultModel: 'not-selected',
    },
  ]);
  const choice = vi.fn();
  const target = await resolveKnowledgeExecution(
    'identity-1',
    { providerId: 'selected-provider', modelId: 'chosen-model' },
    providers as never,
    createAIProviderSecretVaultStub(),
    undefined,
    choice,
  );
  expect(target).toMatchObject({
    providerId: 'selected-provider',
    execution: {
      kind: 'provider',
      providerConfig: { model: 'chosen-model', baseUrl: 'https://example.test/v1' },
    },
  });
  expect(choice).not.toHaveBeenCalled();
});

describe('External Agent query sidepaths', () => {
  it.each(['success', 'failure', 'empty', 'unconfigured'])(
    'routes knowledge query/expand and analytics through offline executor: %s',
    async (outcome) => {
      const { OpenAICompatibleKnowledgeQueryAdapter } =
        await import('../../../../infrastructure/adapters/openai-compatible-knowledge-query.adapter');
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
      const knowledge = new OpenAICompatibleKnowledgeQueryAdapter(
        gateway,
        outcome === 'unconfigured' ? undefined : execute,
      );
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
        indexedNotes: [],
        question: 'Question',
      };
      if (outcome === 'success') {
        expect((await knowledge.query(base)).answer).toBe('External answer');
        expect((await knowledge.expand({ ...base, instruction: 'Expand' })).expandedContent).toBe(
          'External answer',
        );
        expect(execute).toHaveBeenCalledWith('owner', expect.any(String), base.execution);
      } else {
        await expect(knowledge.query(base)).rejects.toThrow();
        await expect(knowledge.expand({ ...base, instruction: 'Expand' })).rejects.toThrow();
      }
      const analyzed = await analytics.query({
        ...base,
        providerConfig: {} as never,
        context: {} as never,
      });
      const expected =
        outcome === 'success' ? 'External answer' : 'Unable to synthesize an answer. Please retry.';
      expect(analyzed.answer).toBe(expected);
      expect(execute).toHaveBeenCalledTimes(outcome === 'unconfigured' ? 0 : 3);
      expect(gateway.complete).not.toHaveBeenCalled();
    },
  );
});

it.each(['unmanaged', 'failed', 'empty', 'empty-output', 'timeout'] as const)(
  'distinguishes retrieval and execution outcomes: %s',
  async (outcome) => {
    const source = new StubKnowledgeSourcePort();
    const note = (await source.listRelevantNotes('identity-1', 'test', 1))[0]!;
    source.listRelevantNotes.mockResolvedValue(
      outcome === 'empty'
        ? []
        : [outcome === 'unmanaged' ? { ...note, knowledgeDocumentId: null } : note],
    );
    source.listIndexableNotes.mockResolvedValue([]);
    const index = new StubKnowledgeIndexRepository();
    const ingestion = new StubKnowledgeIngestionPort();
    const stale = await ingestion.indexNote({ note });
    index.findRelevantNotes.mockResolvedValue([stale]);
    source.getNoteById.mockResolvedValue(null);
    if (outcome === 'failed') ingestion.indexNote.mockRejectedValue(new Error('index unavailable'));
    const sync = new SyncRelevantKnowledgeUseCase(source, index, ingestion);
    const logs = new StubExecutionLogPort();
    const port = new StubKnowledgeQueryPort();
    if (outcome === 'timeout')
      port.query.mockRejectedValue(new AIExecutionError('timeout', 'private diagnostics'));
    if (outcome === 'empty-output')
      port.query.mockResolvedValue({
        answer: '   ',
        citations: [],
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      });
    const useCase = new QueryKnowledgeUseCase(
      new StubProviderConfigRepository([]) as never,
      sync,
      port,
      logs,
      undefined,
      undefined,
      async () => ({ runtimeKind: 'local_agent', connectionId: 'native', modelId: 'selected' }),
    );
    const result = await useCase.execute({ query: 'test' }, { identityId: 'identity-1' } as never);
    expect(index.removeByDocumentRef).toHaveBeenCalledExactlyOnceWith('identity-1', {
      knowledgeSpaceId: SPACE_ID,
      knowledgeDocumentId: DOC_ID,
    });
    if (outcome === 'empty') {
      expect(result).toMatchObject({ ok: true, data: { matchedResourceCount: 0, citations: [] } });
      expect(port.query).not.toHaveBeenCalled();
    } else {
      const codes = {
        unmanaged: 'KNOWLEDGE_IDENTITY_REQUIRED',
        failed: 'KNOWLEDGE_INDEX_FAILED',
        'empty-output': 'VALIDATION_ERROR',
        timeout: 'TIMEOUT',
      };
      expect(result).toMatchObject({ ok: false, error: { code: codes[outcome] } });
      expect(JSON.stringify(result)).not.toContain('private diagnostics');
      if (outcome === 'failed' || outcome === 'unmanaged')
        expect(port.query).not.toHaveBeenCalled();
    }
    expect(logs.record).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: outcome === 'empty' ? 'succeeded' : 'failed',
        operation: 'knowledge.query',
        providerConnectionId: 'native',
        modelId: 'selected',
      }),
    );
  },
);
