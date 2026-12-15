import type { ConversationEventsPowerSync } from './conversation-events.powersync';
import type { IElectronDatabase } from '@memoflow/desktop-contracts';
import type { AIEventMap } from '@memoflow/ai-contracts';
import { AIConversation } from '../../../domain/aggregates/ai-conversation';
import type {
  ArchivedTitleQuery,
  IAIConversationRepository,
} from '../../../domain/repositories/i-ai-conversation-repository';
import { createTypedEventPublisher, eventBus, flushDomainEvents } from '@memoflow/utils/domain';
import { encodeIsoInstant, sqliteIsoInstantMsExpr } from '@memoflow/time';
import { PowerSyncAIConversationMapper, type PowerSyncAIConversationRow } from './mappers';

const aiEventPublisher = createTypedEventPublisher<AIEventMap>(eventBus);

export class PowerSyncAIConversationRepository implements IAIConversationRepository {
  constructor(
    private readonly db: IElectronDatabase,
    readonly events?: ConversationEventsPowerSync,
  ) {}

  async saveStatus(conversation: AIConversation, expectedVersion: number): Promise<boolean> {
    await this.events?.init();
    const saved = await this.db.writeTransaction(async (tx) => {
      // PowerSync view writes report zero rowsAffected even when they land, so the
      // outcome comes from the row read inside this write transaction: identity,
      // deletion and the expected version.
      const current = await tx.getOptional<{ version: number; deleted_at: string | null }>(
        'SELECT COALESCE(version, 1) AS version, deleted_at FROM ai_conversations WHERE id = ? AND identity_id = ? LIMIT 1',
        [String(conversation.id), String(conversation.identityId)],
      );
      if (!current || current.deleted_at || current.version !== expectedVersion) return false;
      await tx.execute(
        'UPDATE ai_conversations SET status = ? WHERE id = ? AND identity_id = ? AND COALESCE(version, 1) = ? AND deleted_at IS NULL',
        [
          conversation.status,
          String(conversation.id),
          String(conversation.identityId),
          expectedVersion,
        ],
      );
      await this.events?.capture(tx, String(conversation.identityId), String(conversation.id));
      return true;
    });
    if (saved) flushDomainEvents(aiEventPublisher, conversation);
    return saved;
  }
  async saveTitle(conversation: AIConversation, expectedVersion: number): Promise<boolean> {
    await this.events?.init();
    const row = PowerSyncAIConversationMapper.toPersistence(conversation);
    const saved = await this.db.writeTransaction(async (tx) => {
      // PowerSync view writes report zero rowsAffected even when they land, so the
      // outcome comes from the row read inside this write transaction: identity,
      // deletion and the expected version.
      const current = await tx.getOptional<{ version: number; deleted_at: string | null }>(
        'SELECT COALESCE(version, 1) AS version, deleted_at FROM ai_conversations WHERE id = ? AND identity_id = ? LIMIT 1',
        [row.id, row.identity_id],
      );
      if (!current || current.deleted_at || current.version !== expectedVersion) return false;
      await tx.execute(
        'UPDATE ai_conversations SET name = ?, version = ?, updated_at = ? WHERE id = ? AND identity_id = ? AND COALESCE(version, 1) = ? AND deleted_at IS NULL',
        [row.name, row.version, row.updated_at, row.id, row.identity_id, expectedVersion],
      );
      await this.events?.capture(tx, row.identity_id, row.id);
      return true;
    });
    if (saved) flushDomainEvents(aiEventPublisher, conversation);
    return saved;
  }

  async save(conversation: AIConversation): Promise<void> {
    await this.events?.init();
    const persisted = PowerSyncAIConversationMapper.toPersistence(conversation);
    await this.db.writeTransaction(async (tx) => {
      const existing = await tx.getOptional<{
        id: string;
        identity_id: string;
      }>(`SELECT id, identity_id FROM ai_conversations WHERE id = ? LIMIT 1`, [persisted.id]);
      if (existing && existing.identity_id !== persisted.identity_id)
        throw new Error('Conversation not found for the current identity.');
      if (existing) {
        await tx.execute(
          `UPDATE ai_conversations
           SET identity_id = ?, name = ?, status = ?, version = ?, updated_at = ?, deleted_at = ?
           WHERE id = ?`,
          [
            persisted.identity_id,
            persisted.name,
            persisted.status,
            persisted.version,
            persisted.updated_at,
            persisted.deleted_at,
            persisted.id,
          ],
        );
      } else {
        await tx.execute(
          `INSERT INTO ai_conversations (
             id, identity_id, name, status, version, created_at, updated_at, deleted_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            persisted.id,
            persisted.identity_id,
            persisted.name,
            persisted.status,
            persisted.version,
            persisted.created_at,
            persisted.updated_at,
            persisted.deleted_at,
          ],
        );
      }
      await this.events?.capture(tx, persisted.identity_id, persisted.id);
    });
    flushDomainEvents(aiEventPublisher, conversation);
  }

  async findByIdForIdentity(
    identityId: string,
    id: string,
    options?: { includeDeleted?: boolean },
  ): Promise<AIConversation | null> {
    const row = await this.db.getOptional<PowerSyncAIConversationRow>(
      `SELECT * FROM ai_conversations WHERE id = ? AND identity_id = ? ${options?.includeDeleted ? '' : 'AND deleted_at IS NULL'} LIMIT 1`,
      [id, identityId],
    );
    return row ? PowerSyncAIConversationMapper.toDomain(row) : null;
  }

  async findByIdentityId(identityId: string): Promise<AIConversation[]> {
    const rows = await this.db.getAll<PowerSyncAIConversationRow>(
      `SELECT * FROM ai_conversations WHERE identity_id = ? AND deleted_at IS NULL ORDER BY ${sqliteIsoInstantMsExpr('updated_at')} DESC`,
      [identityId],
    );
    return rows.map((row) => PowerSyncAIConversationMapper.toDomain(row));
  }

  async countArchivedTitles(identityId: string, title: string): Promise<number> {
    const result = await this.db.getOptional<{ total: number }>(
      "SELECT count(*) AS total FROM ai_conversations WHERE identity_id = ? AND deleted_at IS NULL AND status = 'Archived' AND instr(name, ?) > 0",
      [identityId, title],
    );
    return result?.total ?? 0;
  }

  async searchArchivedTitles(
    identityId: string,
    query: ArchivedTitleQuery,
  ): Promise<AIConversation[]> {
    const time = sqliteIsoInstantMsExpr('updated_at');
    const before = query.before;
    const rows = await this.db.getAll<PowerSyncAIConversationRow>(
      `SELECT * FROM ai_conversations WHERE identity_id = ? AND deleted_at IS NULL AND status = 'Archived'
         AND instr(name, ?) > 0 ${before ? `AND (${time} < ? OR (${time} = ? AND id < ?))` : ''}
       ORDER BY ${time} DESC, id DESC LIMIT ?`,
      [
        identityId,
        query.title,
        ...(before ? [before.updatedAt, before.updatedAt, before.id] : []),
        query.limit,
      ],
    );
    return rows.map((row) => PowerSyncAIConversationMapper.toDomain(row));
  }

  async delete(identityId: string, id: string): Promise<void> {
    await this.events?.init();
    const existing = await this.findByIdForIdentity(identityId, id);
    if (!existing) throw new Error('Conversation not found for the current identity.');
    const now = encodeIsoInstant(Date.now());
    await this.db.writeTransaction(async (tx) => {
      await tx.execute(
        `UPDATE ai_conversations SET status = ?, deleted_at = ?, updated_at = ? WHERE id = ? AND identity_id = ?`,
        ['Archived', now, now, id, identityId],
      );
      await this.events?.capture(tx, identityId, id);
    });
  }

  async recordActivity(identityId: string, id: string, at: number): Promise<void> {
    await this.events?.init();
    const timestamp = encodeIsoInstant(at);
    await this.db.writeTransaction(async (tx) => {
      await tx.execute(
        `UPDATE ai_conversations SET updated_at = ? WHERE id = ? AND identity_id = ? AND deleted_at IS NULL AND ${sqliteIsoInstantMsExpr('updated_at')} < ?`,
        [timestamp, id, identityId, at],
      );
      await this.events?.capture(tx, identityId, id);
    });
  }
}
