/**
 * Conversation repository surface (stage-6 residual 169):
 * Host path only uses save/findByIdForIdentity/findByIdentityId/delete —
 * no bare findById. findByStatus/findRecent/exists stay unwired.
 */
import { describe, expect, it } from 'vitest';
import { AIConversationMemoryRepository } from '../memory/ai-conversation-memory.repository';
import { AIConversation, type IAIConversationRepository } from '../../../domain';
import { ConversationStatus } from '@memoflow/ai-contracts';

describe('AIConversationRepository surface', () => {
  it('memory adapter implements only the wired repository methods', () => {
    const repo: IAIConversationRepository = new AIConversationMemoryRepository();
    const keys = Object.getOwnPropertyNames(Object.getPrototypeOf(repo))
      .filter((key) => key !== 'constructor')
      .sort();

    expect(keys).toEqual(
      expect.arrayContaining(['save', 'findByIdForIdentity', 'findByIdentityId', 'delete']),
    );
    expect(keys).not.toContain('findById');
    expect(keys).not.toContain('findByStatus');
    expect(keys).not.toContain('findRecent');
    expect(keys).not.toContain('exists');

    expect(typeof repo.save).toBe('function');
    expect(typeof repo.findByIdForIdentity).toBe('function');
    expect(typeof repo.findByIdentityId).toBe('function');
    expect(typeof repo.delete).toBe('function');
    expect((repo as { findById?: unknown }).findById).toBeUndefined();
    expect((repo as { findByStatus?: unknown }).findByStatus).toBeUndefined();
    expect((repo as { findRecent?: unknown }).findRecent).toBeUndefined();
    expect((repo as { exists?: unknown }).exists).toBeUndefined();
  });
  it('searches archived titles by owner before limiting, with stable ties and literal matching', async () => {
    const repo = new AIConversationMemoryRepository();
    const add = async (identityId: string, name: string, archived = true) => {
      const row = AIConversation.create({ identityId, name });
      if (archived) row.updateStatus(ConversationStatus.Archived);
      await repo.save(row);
      return row;
    };
    for (let i = 0; i < 102; i++) await add('owner', 'unrelated');
    await add('other', '100% 中文');
    await add('owner', '100x 中文');
    await add('owner', '100% 中文 active', false);
    const rows = [await add('owner', '100% 中文 one'), await add('owner', '100% 中文 two')];
    const page = await repo.searchArchivedTitles('owner', { title: '% 中文', limit: 1 });
    expect(page).toHaveLength(1);
    const [first] = page;
    const next = await repo.searchArchivedTitles('owner', {
      title: '% 中文',
      limit: 1,
      before: { updatedAt: first!.updatedAt.getTime(), id: String(first!.id) },
    });
    expect(new Set([...page, ...next].map((row) => String(row.id)))).toEqual(
      new Set(rows.map((row) => String(row.id))),
    );
  });
});
