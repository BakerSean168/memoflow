import type { ExecutionContext } from '@memoflow/transport-contracts';
import type {
  IAIExecutionRecordPort,
  IKnowledgeIndexRepository,
  IKnowledgeIngestionPort,
  IKnowledgeSourcePort,
  KnowledgeSourceNote,
  KnowledgeIndexedNote,
} from '../../ports';
import { createLogger } from '@memoflow/utils/logger';
import {
  resolveSourceContentHash,
  recordExecution,
  type SyncKnowledgeNotesOptions,
  type SyncKnowledgeNotesResult,
} from './ai-knowledge-index-helpers';

const logger = createLogger('SyncKnowledgeNotesUseCase');

/**
 * 同步知识笔记索引
 */
export class SyncKnowledgeNotesUseCase {
  constructor(
    private readonly knowledgeSourcePort: Pick<IKnowledgeSourcePort, 'withIndexWrite'>,
    private readonly knowledgeIndexRepository: IKnowledgeIndexRepository,
    private readonly knowledgeIngestionPort: IKnowledgeIngestionPort,
    private readonly executionRecordPort?: IAIExecutionRecordPort,
  ) {}

  async execute(
    resources: KnowledgeSourceNote[],
    cx: ExecutionContext,
    options?: SyncKnowledgeNotesOptions,
  ): Promise<SyncKnowledgeNotesResult> {
    const stableResources = resources.filter(
      (
        resource,
      ): resource is KnowledgeSourceNote & {
        knowledgeDocumentId: NonNullable<KnowledgeSourceNote['knowledgeDocumentId']>;
      } => resource.knowledgeDocumentId !== null,
    );
    if (stableResources.length === 0) {
      return {
        indexedNotes: [],
        indexedCount: 0,
        reusedCount: 0,
        failedCount: 0,
        results: [],
      };
    }

    const requestedAt = Date.now();
    const documentRefs = stableResources.map((resource) => ({
      knowledgeSpaceId: resource.knowledgeSpaceId,
      knowledgeDocumentId: resource.knowledgeDocumentId,
    }));
    const cachedResources = await this.knowledgeIndexRepository.findByDocumentRefs(
      cx.identityId,
      documentRefs,
    );
    const cachedByDocumentRef = new Map<string, KnowledgeIndexedNote>(
      cachedResources.map(
        (resource) =>
          [`${resource.knowledgeSpaceId}\0${resource.knowledgeDocumentId}`, resource] as const,
      ),
    );

    const indexedNotes: KnowledgeIndexedNote[] = [];
    const results: SyncKnowledgeNotesResult['results'] = [];
    let indexedCount = 0;
    let reusedCount = 0;
    let failedCount = 0;

    for (const resource of stableResources) {
      const cacheKey = `${resource.knowledgeSpaceId}\0${resource.knowledgeDocumentId}`;
      const cached = cachedByDocumentRef.get(cacheKey);
      const sourceContentHash = resolveSourceContentHash(resource);
      const canReuse = !options?.force && cached && cached.sourceContentHash === sourceContentHash;

      if (canReuse && cached) {
        const refreshed = {
          ...cached,
          repositoryId: resource.repositoryId,
          knowledgeSpaceId: resource.knowledgeSpaceId,
          sourcePath: resource.sourcePath,
          sourceContentHash,
          sourceVersion: resource.sourceVersion,
          title: resource.title,
          mimeType: resource.mimeType,
          metadata: { ...cached.metadata, ...(resource.metadata ?? {}) },
        } satisfies KnowledgeIndexedNote;
        await this.knowledgeSourcePort.withIndexWrite(
          resource.repositoryId,
          () => this.knowledgeIndexRepository.upsert(refreshed),
          resource.sourcePath,
        );
        indexedNotes.push(refreshed);
        results.push({
          knowledgeDocumentId: resource.knowledgeDocumentId,
          sourcePath: resource.sourcePath,
          status: 'reused',
        });
        reusedCount += 1;
        continue;
      }

      let indexed: KnowledgeIndexedNote;
      try {
        indexed = await this.knowledgeIngestionPort.indexNote({
          note: resource,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Failed to index knowledge note';
        failedCount += 1;
        results.push({
          knowledgeDocumentId: resource.knowledgeDocumentId,
          sourcePath: resource.sourcePath,
          status: 'failed',
          error: message,
        });
        logger.error('Knowledge indexing failed', {
          error,
          identityId: cx.identityId,
          knowledgeDocumentId: resource.knowledgeDocumentId,
          sourcePath: resource.sourcePath,
        });

        await this.knowledgeSourcePort.withIndexWrite(
          resource.repositoryId,
          () =>
            this.knowledgeIndexRepository.markFailed({
              identityId: cx.identityId,
              repositoryId: resource.repositoryId,
              knowledgeSpaceId: resource.knowledgeSpaceId,
              knowledgeDocumentId: resource.knowledgeDocumentId,
              sourcePath: resource.sourcePath,
              sourceContentHash,
              sourceVersion: resource.sourceVersion,
              title: resource.title,
              mimeType: resource.mimeType,
              metadata: resource.metadata ?? {},
              error: message,
            }),
          resource.sourcePath,
        );
        continue;
      }
      await this.knowledgeSourcePort.withIndexWrite(
        resource.repositoryId,
        () => this.knowledgeIndexRepository.upsert(indexed),
        resource.sourcePath,
      );
      indexedNotes.push(indexed);
      results.push({
        knowledgeDocumentId: resource.knowledgeDocumentId,
        sourcePath: resource.sourcePath,
        status: 'indexed',
      });
      indexedCount += 1;
    }

    // A Desktop batch belongs to one binding; server batches are owner-scoped.
    await this.knowledgeSourcePort.withIndexWrite(stableResources[0]!.repositoryId, () =>
      this.knowledgeIndexRepository.markRequested(cx.identityId, documentRefs, requestedAt),
    );

    await recordExecution(this.executionRecordPort, {
      identityId: cx.identityId,
      operation: 'knowledge.index.sync',
      outcome: failedCount > 0 ? 'failed' : 'succeeded',
      ...(options?.requestId ? { requestId: options.requestId } : {}),
      ...(failedCount > 0
        ? { errorCategory: 'partial_failure', safeError: 'Knowledge indexing partially failed' }
        : {}),
      latencyMs: Date.now() - requestedAt,
    });

    return {
      indexedNotes,
      indexedCount,
      reusedCount,
      failedCount,
      results,
    };
  }
}
