/**
 * Residual 969: knowledge-index value helpers sole import
 * (../knowledge-index-value-helpers.ts).
 * Residual 979: toPrismaJson sole import (./to-prisma-json.ts).
 */
import { randomUUID } from 'node:crypto';

import type { PrismaClient } from '@memoflow/database';
import type { Prisma } from '@memoflow/database/prisma';
import { toPrismaJson } from './to-prisma-json';
import type {
  IKnowledgeIndexRepository,
  KnowledgeIndexDiagnostics,
  KnowledgeIndexFailureRecord,
  KnowledgeIndexedNote,
  KnowledgeDocumentIndexRef,
} from '../../../application/ports';
import {
  toChunkArray,
  toNumberArray,
  toStringArray,
  scoreIndexedResource,
} from '../knowledge-index-value-helpers';

type KnowledgeIndexEntryRow = {
  id: string;
  identityId: string;
  repositoryId: string;
  knowledgeSpaceId: string;
  knowledgeDocumentId: string;
  sourcePath: string;
  title: string | null;
  mimeType: string;
  sourceContentHash: string;
  sourceVersion: string | null;
  status: string;
  summary: string | null;
  keywords: Prisma.JsonValue | null;
  embedding: Prisma.JsonValue | null;
  chunks: Prisma.JsonValue | null;
  metadata: Prisma.JsonValue | null;
  error: string | null;
  indexedAt: Date;
  lastRequestedAt: Date | null;
};

function toObjectRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {};
  }

  return { ...(value as Record<string, unknown>) };
}

function mapEntryRowToIndexedResource(row: KnowledgeIndexEntryRow): KnowledgeIndexedNote | null {
  if (row.status !== 'indexed') {
    return null;
  }

  const metadata = toObjectRecord(row.metadata);
  return {
    identityId: row.identityId,
    repositoryId: row.repositoryId,
    knowledgeSpaceId: row.knowledgeSpaceId,
    knowledgeDocumentId: row.knowledgeDocumentId,
    sourcePath: row.sourcePath,
    sourceContentHash: row.sourceContentHash,
    sourceVersion: row.sourceVersion,
    title: row.title ?? undefined,
    mimeType: row.mimeType,
    summary: row.summary ?? '',
    keywords: toStringArray(row.keywords),
    embedding: toNumberArray(row.embedding),
    chunks: toChunkArray(row.chunks),
    metadata,
  } satisfies KnowledgeIndexedNote;
}

/** Soft residual 1195: scoreIndexedResource dual retired onto knowledge-index-value-helpers sole. */

export class AIKnowledgeIndexPrismaRepository implements IKnowledgeIndexRepository {
  constructor(private readonly prisma: PrismaClient) {}

  async listDocumentRefs(identityId: string): Promise<KnowledgeDocumentIndexRef[]> {
    return this.prisma.aiKnowledgeIndexEntry.findMany({
      where: { identityId, deletedAt: null },
      select: { knowledgeSpaceId: true, knowledgeDocumentId: true },
    });
  }

  async getDiagnostics(): Promise<KnowledgeIndexDiagnostics> {
    return {
      persistenceBackend: 'prisma-index-table',
      persistenceStatus: 'enabled',
      vectorRecallBackend: 'local-js-hybrid',
      vectorRecallStatus: 'fallback',
      vectorRecallReason:
        'Indexed recall ranks JSON-backed notes locally without a database vector query.',
    };
  }

  async findRelevantNotes(
    identityId: string,
    query: string,
    limit: number,
  ): Promise<KnowledgeIndexedNote[]> {
    if (limit <= 0) {
      return [];
    }

    const trimmedQuery = query.trim();
    const scanLimit = trimmedQuery.length === 0 ? limit : Math.min(Math.max(limit * 4, 40), 200);

    const rows = (await this.prisma.aiKnowledgeIndexEntry.findMany({
      where: {
        identityId,
        status: 'indexed',
        deletedAt: null,
      },
      orderBy: [{ lastRequestedAt: 'desc' }, { indexedAt: 'desc' }],
      take: scanLimit,
    })) as KnowledgeIndexEntryRow[];

    const indexedNotes = rows
      .map((row) => mapEntryRowToIndexedResource(row))
      .filter((item): item is KnowledgeIndexedNote => item !== null);

    if (trimmedQuery.length === 0) {
      return indexedNotes.slice(0, limit);
    }

    return indexedNotes
      .map((resource) => ({
        resource,
        score: scoreIndexedResource(resource, trimmedQuery),
      }))
      .filter(({ score }) => score > 0)
      .sort((left, right) => right.score - left.score)
      .slice(0, limit)
      .map(({ resource }) => resource);
  }

  async findByDocumentRefs(
    identityId: string,
    documentRefs: KnowledgeDocumentIndexRef[],
  ): Promise<KnowledgeIndexedNote[]> {
    if (documentRefs.length === 0) {
      return [];
    }

    const rows = (await this.prisma.aiKnowledgeIndexEntry.findMany({
      where: {
        identityId,
        OR: documentRefs.map((documentRef) => ({
          knowledgeSpaceId: documentRef.knowledgeSpaceId,
          knowledgeDocumentId: documentRef.knowledgeDocumentId,
        })),
        deletedAt: null,
      },
    })) as KnowledgeIndexEntryRow[];
    return rows
      .map((row) => mapEntryRowToIndexedResource(row))
      .filter((item): item is KnowledgeIndexedNote => item !== null);
  }

  async upsert(resource: KnowledgeIndexedNote): Promise<void> {
    await this.prisma.aiKnowledgeIndexEntry.upsert({
      where: {
        knowledgeSpaceId_knowledgeDocumentId: {
          knowledgeSpaceId: resource.knowledgeSpaceId,
          knowledgeDocumentId: resource.knowledgeDocumentId,
        },
      },
      create: {
        id: randomUUID(),
        identityId: resource.identityId,
        repositoryId: resource.repositoryId,
        knowledgeSpaceId: resource.knowledgeSpaceId,
        knowledgeDocumentId: resource.knowledgeDocumentId,
        sourcePath: resource.sourcePath,
        title: resource.title,
        mimeType: resource.mimeType,
        sourceContentHash: resource.sourceContentHash,
        sourceVersion: resource.sourceVersion,
        status: 'indexed',
        summary: resource.summary,
        keywords: toPrismaJson(resource.keywords),
        embedding: toPrismaJson(resource.embedding),
        chunks: toPrismaJson(resource.chunks),
        metadata: toPrismaJson(resource.metadata),
        error: null,
        indexedAt: new Date(),
        lastRequestedAt: new Date(),
      },
      update: {
        repositoryId: resource.repositoryId,
        sourcePath: resource.sourcePath,
        title: resource.title,
        mimeType: resource.mimeType,
        sourceContentHash: resource.sourceContentHash,
        sourceVersion: resource.sourceVersion,
        status: 'indexed',
        summary: resource.summary,
        keywords: toPrismaJson(resource.keywords),
        embedding: toPrismaJson(resource.embedding),
        chunks: toPrismaJson(resource.chunks),
        metadata: toPrismaJson(resource.metadata),
        error: null,
        indexedAt: new Date(),
        lastRequestedAt: new Date(),
        deletedAt: null,
      },
    });
  }

  async markRequested(
    identityId: string,
    documentRefs: KnowledgeDocumentIndexRef[],
    requestedAt: number,
  ): Promise<void> {
    if (documentRefs.length === 0) {
      return;
    }

    await this.prisma.aiKnowledgeIndexEntry.updateMany({
      where: {
        identityId,
        OR: documentRefs.map((documentRef) => ({
          knowledgeSpaceId: documentRef.knowledgeSpaceId,
          knowledgeDocumentId: documentRef.knowledgeDocumentId,
        })),
        deletedAt: null,
      },
      data: {
        lastRequestedAt: new Date(requestedAt),
      },
    });
  }

  async markFailed(record: KnowledgeIndexFailureRecord): Promise<void> {
    await this.prisma.aiKnowledgeIndexEntry.upsert({
      where: {
        knowledgeSpaceId_knowledgeDocumentId: {
          knowledgeSpaceId: record.knowledgeSpaceId,
          knowledgeDocumentId: record.knowledgeDocumentId,
        },
      },
      create: {
        id: randomUUID(),
        identityId: record.identityId,
        repositoryId: record.repositoryId,
        knowledgeSpaceId: record.knowledgeSpaceId,
        knowledgeDocumentId: record.knowledgeDocumentId,
        sourcePath: record.sourcePath,
        title: record.title,
        mimeType: record.mimeType,
        sourceContentHash: record.sourceContentHash,
        sourceVersion: record.sourceVersion,
        status: 'failed',
        summary: null,
        keywords: toPrismaJson([]),
        embedding: toPrismaJson([]),
        chunks: toPrismaJson([]),
        metadata: toPrismaJson(record.metadata),
        error: record.error,
        indexedAt: new Date(),
        lastRequestedAt: new Date(),
      },
      update: {
        repositoryId: record.repositoryId,
        sourcePath: record.sourcePath,
        title: record.title,
        mimeType: record.mimeType,
        sourceContentHash: record.sourceContentHash,
        sourceVersion: record.sourceVersion,
        status: 'failed',
        summary: null,
        keywords: toPrismaJson([]),
        embedding: toPrismaJson([]),
        chunks: toPrismaJson([]),
        metadata: toPrismaJson(record.metadata),
        error: record.error,
        indexedAt: new Date(),
        lastRequestedAt: new Date(),
        deletedAt: null,
      },
    });
  }

  async removeByDocumentRef(
    identityId: string,
    documentRef: KnowledgeDocumentIndexRef,
  ): Promise<void> {
    await this.prisma.aiKnowledgeIndexEntry.updateMany({
      where: {
        identityId,
        knowledgeSpaceId: documentRef.knowledgeSpaceId,
        knowledgeDocumentId: documentRef.knowledgeDocumentId,
        deletedAt: null,
      },
      data: { deletedAt: new Date() },
    });
  }
}
