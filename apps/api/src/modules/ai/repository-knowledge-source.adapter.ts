import type { KnowledgeContextSource } from '@memoflow/ai-contracts';
/**
 * App-local AI host adapter (API lane).
 * apps/api 本地的 AI 宿主适配器（API lane）。
 *
 * Import seam: this adapter consumes the public `@memoflow/ai/ports` seam and
 * `@memoflow/database`. It must never import the package-internal `/server`
 * subpath (any deep package-internal path). Only
 * `apps/api/src/runtime/compose-ai.ts` imports the package `/api` transport
 * seam; app-local adapters stay behind the port interfaces.
 *
 * 导入边界：本适配器只使用公开的 `@memoflow/ai/ports` seam 与
 * `@memoflow/database`，绝不导入包内 `/server` 子路径（或任何包内深路径）。
 * 只有 `apps/api/src/runtime/compose-ai.ts` 导入 package `/api` transport seam；
 * app-local adapter 保持在 port 接口之后。
 */
import { createHash } from 'node:crypto';
import type { IKnowledgeSourcePort, KnowledgeSourceNote } from '@memoflow/ai/ports';
import type { PrismaClient } from '@memoflow/database';

/**
 * Residual 1153 keep-boundary: GitHub knowledge-projection search tokenize.
 * Includes CJK range \u4e00-\u9fff for Chinese note path/title/content scoring.
 * Soft residual 1153: AI knowledge-index tokenize stays ASCII alnum+underscore only (no force-merge).
 */
function tokenize(text: string): string[] {
  return (text.toLowerCase().match(/[a-z0-9\u4e00-\u9fff_]+/g) ?? []).filter(
    (token) => token.length > 1,
  );
}

function scoreNote(resource: KnowledgeSourceNote, query: string): number {
  const tokens = new Set(tokenize(query));
  const haystack =
    `${resource.title ?? ''} ${resource.sourcePath} ${resource.content}`.toLowerCase();
  let score = 0;
  for (const token of tokens) {
    if (haystack.includes(token)) score += 1;
  }
  const normalizedQuery = query.trim().toLowerCase();
  if (normalizedQuery && (resource.title ?? '').toLowerCase().includes(normalizedQuery)) score += 2;
  return score;
}

/**
 * AI reads the GitHub-derived projection, never the legacy database resource
 * table. The projection remains rebuildable from the repository default branch.
 */
export class RepositoryKnowledgeSourceAdapter implements IKnowledgeSourcePort {
  constructor(
    private readonly db: PrismaClient,
    _storageBaseDir?: string,
  ) {}

  async listRelevantNotes(
    identityId: string,
    query: string,
    limit: number,
  ): Promise<KnowledgeSourceNote[]> {
    const resources = await this.loadNotes(identityId, limit * 3, false);
    return resources
      .map((resource) => ({ resource, score: scoreNote(resource, query) }))
      .filter(({ score }) => score > 0 || query.trim().length === 0)
      .sort((left, right) => right.score - left.score)
      .slice(0, limit)
      .map(({ resource }) => resource);
  }

  // Server projections can span multiple connected repositories. There is no
  // process-local Vault binding to lock for an identity-scoped database write.
  withIndexWrite(_repositoryId: string | null, write: () => Promise<void>) {
    return write();
  }

  async readIndexSnapshot(identityId: string, limit: number) {
    const [entries, rows] = await this.db.$transaction(
      [
        this.db.knowledgeNoteProjection.findMany({
          where: {
            deletedAt: null,
            knowledgeDocumentId: { not: null },
            binding: { identityId, disconnectedAt: null },
          },
          select: { knowledgeDocumentId: true, binding: { select: { knowledgeSpaceId: true } } },
        }),
        this.loadRows(identityId, limit, true),
      ],
      { isolationLevel: 'RepeatableRead' },
    );
    const manifest = entries.flatMap(({ knowledgeDocumentId, binding }) =>
      knowledgeDocumentId
        ? [{ knowledgeDocumentId, knowledgeSpaceId: binding.knowledgeSpaceId }]
        : [],
    );
    return {
      repositoryId: null,
      manifest,
      resources: rows.map((row) => this.toKnowledgeNote(identityId, row)),
    };
  }

  async listIndexableNotes(identityId: string, limit: number): Promise<KnowledgeSourceNote[]> {
    return this.loadNotes(identityId, limit);
  }

  async getNoteBySource(
    identityId: string,
    source: KnowledgeContextSource,
  ): Promise<KnowledgeSourceNote | null> {
    if (source.kind !== 'github_projection') return null;
    const row = await this.db.knowledgeNoteProjection.findFirst({
      where: {
        bindingId: source.bindingId,
        relativePath: source.relativePath,
        contentHash: source.contentHash,
        deletedAt: null,
        binding: { identityId, disconnectedAt: null },
      },
      include: { binding: { select: { knowledgeSpaceId: true } } },
    });
    return row ? this.toKnowledgeNote(identityId, row) : null;
  }

  async getNoteById(
    identityId: string,
    knowledgeDocumentId: string,
    knowledgeSpaceId?: string,
  ): Promise<KnowledgeSourceNote | null> {
    const row = await this.db.knowledgeNoteProjection.findFirst({
      where: {
        knowledgeDocumentId,
        deletedAt: null,
        binding: {
          identityId,
          disconnectedAt: null,
          ...(knowledgeSpaceId ? { knowledgeSpaceId } : {}),
        },
      },
      include: { binding: { select: { knowledgeSpaceId: true } } },
    });
    return row ? this.toKnowledgeNote(identityId, row) : null;
  }

  private async loadNotes(
    identityId: string,
    limit: number,
    stableOnly = true,
  ): Promise<KnowledgeSourceNote[]> {
    const rows = await this.loadRows(identityId, limit, stableOnly);
    return rows
      .filter((row) => !stableOnly || row.knowledgeDocumentId !== null)
      .map((row) => this.toKnowledgeNote(identityId, row));
  }

  private loadRows(identityId: string, limit: number, stableOnly: boolean) {
    return this.db.knowledgeNoteProjection.findMany({
      where: {
        deletedAt: null,
        ...(stableOnly ? { knowledgeDocumentId: { not: null } } : {}),
        binding: { identityId, disconnectedAt: null },
      },
      include: { binding: { select: { knowledgeSpaceId: true } } },
      orderBy: { updatedAt: 'desc' },
      take: limit,
    });
  }

  private toKnowledgeNote(
    identityId: string,
    row: {
      id: string;
      knowledgeDocumentId: string | null;
      bindingId: string;
      relativePath: string;
      markdownContent: string;
      frontmatter: unknown;
      blobSha: string;
      contentHash: string;
      commitSha: string;
      binding: { knowledgeSpaceId: string };
    },
  ): KnowledgeSourceNote {
    const frontmatter =
      row.frontmatter && typeof row.frontmatter === 'object' && !Array.isArray(row.frontmatter)
        ? (row.frontmatter as Record<string, unknown>)
        : {};
    const title =
      typeof frontmatter['title'] === 'string'
        ? frontmatter['title']
        : (row.relativePath.split('/').slice(-1)[0]?.replace(/\.md$/i, '') ?? row.relativePath);
    const sourceContentHash =
      row.contentHash || createHash('sha256').update(row.markdownContent).digest('hex');
    return {
      identityId,
      repositoryId: row.bindingId,
      knowledgeSpaceId: row.binding.knowledgeSpaceId,
      knowledgeDocumentId: row.knowledgeDocumentId,
      sourcePath: row.relativePath,
      sourceContentHash,
      sourceVersion: row.commitSha,
      title,
      mimeType: 'text/markdown',
      content: row.markdownContent,
      metadata: {
        frontmatter,
        blobSha: row.blobSha,
        contentHash: sourceContentHash,
        contentDigest: sourceContentHash,
        knowledgeDocumentId: row.knowledgeDocumentId,
        knowledgeSpaceId: row.binding.knowledgeSpaceId,
        sourceType: 'github-default-branch-projection',
      },
    };
  }
}
