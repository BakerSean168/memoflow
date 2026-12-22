import { describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@memoflow/database';
import { RepositoryKnowledgeCloudDataPurgerAdapter } from './repository-knowledge-cloud-data-purger.adapter';

describe('RepositoryKnowledgeCloudDataPurgerAdapter', () => {
  it.each([0, 1])(
    'only purges an active binding owned by the caller (matches %i)',
    async (count) => {
      const deleteMany = vi.fn(async () => ({ count }));
      const db = { knowledgeRemoteBinding: { deleteMany } } as unknown as PrismaClient;
      await expect(
        new RepositoryKnowledgeCloudDataPurgerAdapter(db).purge('owner', 'connection'),
      ).resolves.toBe(count === 1);
      expect(deleteMany).toHaveBeenCalledExactlyOnceWith({
        where: { id: 'connection', identityId: 'owner', disconnectedAt: null },
      });
    },
  );
});
