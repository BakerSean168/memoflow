import type { ArchivedTitleQuery } from '../../../domain/repositories/i-ai-conversation-repository';
import type { ConversationEventSource } from '../../../domain/repositories/conversation-events.port';
import type { PrismaClient, AiConversation as PrismaAiConversation } from '@memoflow/database';
import type { IAIConversationRepository } from '../../../domain';
import { AIConversation } from '../../../domain/aggregates/ai-conversation';
import type { AIEventMap } from '@memoflow/ai-contracts';
import { ConversationStatus } from '@memoflow/ai-contracts';
import { AiConversationId } from '../../../domain/value-objects/ai-conversation-id';
import { IdentityId } from '@memoflow/utils/domain';
import { createTypedEventPublisher, eventBus, flushDomainEvents } from '@memoflow/utils/domain';

const aiEventPublisher = createTypedEventPublisher<AIEventMap>(eventBus);

export class AIConversationPrismaRepository implements IAIConversationRepository {
  constructor(
    private readonly prisma: Pick<PrismaClient, 'aiConversation'>,
    readonly events?: ConversationEventSource,
  ) {}

  async saveStatus(conversation: AIConversation, expectedVersion: number): Promise<boolean> {
    await this.events?.init();
    const current = await this.findByIdForIdentity(
      String(conversation.identityId),
      String(conversation.id),
    );
    if (!current) return false;
    const result = await this.prisma.aiConversation.updateMany({
      where: {
        id: String(current.id),
        identityId: String(current.identityId),
        deletedAt: null,
        version: expectedVersion,
        updatedAt: current.updatedAt,
      },
      data: { status: conversation.status, updatedAt: current.updatedAt },
    });
    if (result.count !== 1) return false;
    flushDomainEvents(aiEventPublisher, conversation);
    return true;
  }
  async saveTitle(conversation: AIConversation, expectedVersion: number): Promise<boolean> {
    await this.events?.init();
    const dto = conversation.toServerDTO();
    const result = await this.prisma.aiConversation.updateMany({
      where: {
        id: String(dto.id),
        identityId: String(dto.identityId),
        deletedAt: null,
        version: expectedVersion,
      },
      data: {
        name: dto.name,
        version: dto.version,
        updatedAt: new Date(dto.updatedAt),
      },
    });
    if (result.count !== 1) return false;
    flushDomainEvents(aiEventPublisher, conversation);
    return true;
  }

  async save(conversation: AIConversation): Promise<void> {
    await this.events?.init();
    const dto = conversation.toServerDTO();
    const existing = await this.prisma.aiConversation.findUnique({
      where: { id: String(dto.id) },
      select: { identityId: true },
    });
    if (existing && existing.identityId !== String(dto.identityId)) {
      throw new Error('Conversation not found for the current identity.');
    }
    await this.prisma.aiConversation.upsert({
      where: { id: String(dto.id) },
      create: {
        id: String(dto.id),
        identityId: String(dto.identityId),
        name: dto.name,
        status: dto.status,
        version: dto.version,
        createdAt: new Date(dto.createdAt),
        updatedAt: new Date(dto.updatedAt),
        deletedAt: dto.deletedAt != null ? new Date(dto.deletedAt) : null,
      },
      update: {
        name: dto.name,
        status: dto.status,
        version: dto.version,
        updatedAt: new Date(dto.updatedAt),
        deletedAt: dto.deletedAt != null ? new Date(dto.deletedAt) : null,
      },
    });
    flushDomainEvents(aiEventPublisher, conversation);
  }

  async findByIdForIdentity(
    identityId: string,
    id: string,
    options?: { includeDeleted?: boolean },
  ): Promise<AIConversation | null> {
    const row = await this.prisma.aiConversation.findFirst({
      where: { id, identityId, ...(options?.includeDeleted ? {} : { deletedAt: null }) },
    });
    return row ? this.toDomain(row) : null;
  }

  async findByIdentityId(identityId: string): Promise<AIConversation[]> {
    const rows = await this.prisma.aiConversation.findMany({
      where: { identityId, deletedAt: null },
      orderBy: { updatedAt: 'desc' },
    });
    return rows.map((row) => this.toDomain(row));
  }

  async countArchivedTitles(identityId: string, title: string): Promise<number> {
    return this.prisma.aiConversation.count({
      where: {
        identityId,
        deletedAt: null,
        status: 'Archived',
        name: { contains: title.replace(/[\\%_]/g, '\\$&') },
      },
    });
  }

  async searchArchivedTitles(
    identityId: string,
    query: ArchivedTitleQuery,
  ): Promise<AIConversation[]> {
    const before = query.before;
    const escaped = query.title.replace(/[\\%_]/g, '\\$&');
    const rows = await this.prisma.aiConversation.findMany({
      where: {
        identityId,
        deletedAt: null,
        status: 'Archived',
        name: { contains: escaped },
        ...(before && {
          OR: [
            { updatedAt: { lt: new Date(before.updatedAt) } },
            { updatedAt: new Date(before.updatedAt), id: { lt: before.id } },
          ],
        }),
      },
      orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
      take: query.limit,
    });
    return rows.map((row) => this.toDomain(row));
  }

  async delete(identityId: string, id: string): Promise<void> {
    await this.events?.init();
    const updated = await this.prisma.aiConversation.updateMany({
      where: { id, identityId, deletedAt: null },
      data: { status: 'Archived', deletedAt: new Date() },
    });
    if (updated.count !== 1) throw new Error('Conversation not found for the current identity.');
  }

  private toDomain(row: PrismaAiConversation): AIConversation {
    return AIConversation.load({
      id: AiConversationId.of(row.id),
      identityId: IdentityId.of(row.identityId),
      name: row.name,
      status: row.status as ConversationStatus,
      version: row.version,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      deletedAt: row.deletedAt,
    });
  }

  async recordActivity(identityId: string, id: string, at: number): Promise<void> {
    await this.events?.init();
    await this.prisma.aiConversation.updateMany({
      where: { id, identityId, deletedAt: null, updatedAt: { lt: new Date(at) } },
      data: { updatedAt: new Date(at) },
    });
  }
}
