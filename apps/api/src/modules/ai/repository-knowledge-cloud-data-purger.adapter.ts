import type { PrismaClient } from '@memoflow/database';

export class RepositoryKnowledgeCloudDataPurgerAdapter {
  constructor(private readonly db: PrismaClient) {}

  async purge(identityId: string, connectionId: string): Promise<boolean> {
    const { count } = await this.db.knowledgeRemoteBinding.deleteMany({
      where: { id: connectionId, identityId, disconnectedAt: null },
    });
    return count === 1;
  }
}
