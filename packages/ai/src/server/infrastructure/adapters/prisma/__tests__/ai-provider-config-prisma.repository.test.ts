import { describe, expect, it, vi } from 'vitest';

import type { PrismaClient } from '@memoflow/database';

import { AIProviderConfigPrismaRepository } from '../ai-provider-config-prisma.repository';

describe('AIProviderConfigPrismaRepository', () => {
  it('reads only the opaque credential reference', async () => {
    const aiProviderConfig = {
      findUnique: vi.fn(async () => ({ identityId: 'identity-1' })),
      updateMany: vi.fn(async () => ({ count: 1 })),
      findFirst: vi.fn(async () => ({
        id: 'provider-1',
        identityId: 'identity-1',
        name: 'Main provider',
        providerDefinitionId: 'openai',
        baseUrl: 'https://api.openai.com/v1',
        credentialRef: 'credential-test',
        defaultModel: 'gpt-4o-mini',
        availableModels: '[]',
        isActive: true,
        isDefault: true,
        priority: 100,
        version: 1,
        createdAt: new Date('2026-03-26T00:00:00.000Z'),
        updatedAt: new Date('2026-03-26T00:00:00.000Z'),
        deletedAt: null,
      })),
    };
    const transactionClient = {
      aiProviderConfig,
      $queryRawUnsafe: vi.fn(async () => [{ acquired: true }]),
    };
    const prisma = {
      aiProviderConfig,
      $transaction: vi.fn(async (callback) => callback(transactionClient)),
    };

    const repository = new AIProviderConfigPrismaRepository(prisma as unknown as PrismaClient);

    const provider = await repository.findByIdForIdentity('identity-1', 'provider-1');

    expect(provider?.credentialRef).toBe('credential-test');
    expect(JSON.stringify(provider)).not.toContain('plain-secret');
    expect(JSON.stringify(provider)).not.toContain('availableModels');
  });

  it('constructs without a cipher/key because repositories never resolve credentials', async () => {
    const originalKey = process.env.AI_PROVIDER_ENCRYPTION_KEY;
    delete process.env.AI_PROVIDER_ENCRYPTION_KEY;
    try {
      const aiProviderConfig = {
        count: vi.fn(async () => 0),
        findUnique: vi.fn(async () => null),
        findFirst: vi.fn(async (): Promise<{ id: string; version: number } | null> => null),
        updateMany: vi.fn(async () => ({ count: 1 })),
      };
      const transactionClient = {
        aiProviderConfig,
        $queryRawUnsafe: vi.fn(async () => [{ acquired: true }]),
      };
      const prisma = {
        aiProviderConfig,
        $transaction: vi.fn(async (callback) => callback(transactionClient)),
      };
      // No cipher injected and no env key: construction must NOT throw (lazy),
      // and operations that never touch encrypted fields must work.
      const repository = new AIProviderConfigPrismaRepository(prisma as unknown as PrismaClient);
      await expect(repository.findByIdForIdentity('identity-1', 'provider-1')).resolves.toBeNull();

      aiProviderConfig.findFirst.mockResolvedValueOnce({ id: 'provider-1', version: 1 });
      await expect(
        repository.updateEditableFields({
          identityId: 'identity-1',
          id: 'provider-1',
          expectedVersion: 1,
          fields: { name: 'Main provider', isActive: true, isDefault: true },
          updatedAt: Date.now(),
        }),
      ).resolves.toBe('UPDATED');
    } finally {
      if (originalKey === undefined) {
        delete process.env.AI_PROVIDER_ENCRYPTION_KEY;
      } else {
        process.env.AI_PROVIDER_ENCRYPTION_KEY = originalKey;
      }
    }
  });

  it('selects a default through one transaction and never clears it for an unavailable provider', async () => {
    const aiProviderConfig = {
      findFirst: vi.fn(async () => ({ id: 'provider-2' })),
      updateMany: vi.fn(async () => ({ count: 1 })),
    };
    const transactionClient = {
      aiProviderConfig,
      $queryRawUnsafe: vi.fn(async () => [{ acquired: true }]),
    };
    const prisma = {
      aiProviderConfig,
      $transaction: vi.fn(async (callback) => callback(transactionClient)),
    };
    const repository = new AIProviderConfigPrismaRepository(prisma as unknown as PrismaClient);

    await expect(repository.setDefaultForIdentity('identity-1', 'provider-2')).resolves.toBe('SET');
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(aiProviderConfig.updateMany).toHaveBeenCalledTimes(2);
    expect(aiProviderConfig.updateMany.mock.calls[0]?.[0]).toMatchObject({
      where: { identityId: 'identity-1', id: { not: 'provider-2' }, isDefault: true },
      data: { isDefault: false, version: { increment: 1 } },
    });

    aiProviderConfig.findFirst.mockResolvedValueOnce(null);
    await expect(repository.setDefaultForIdentity('identity-1', 'missing')).resolves.toBe(
      'NOT_FOUND',
    );
    expect(aiProviderConfig.updateMany).toHaveBeenCalledTimes(2);
  });

  it('uses a blocking identity lock so competing selections serialize instead of failing', async () => {
    const aiProviderConfig = {
      findFirst: vi.fn(async () => ({ id: 'provider-2' })),
      updateMany: vi.fn(async () => ({ count: 1 })),
    };
    const transactionClient = {
      aiProviderConfig,
      $queryRawUnsafe: vi.fn(async () => [{}]),
    };
    const prisma = {
      $transaction: vi.fn(async (callback) => callback(transactionClient)),
    };
    const repository = new AIProviderConfigPrismaRepository(prisma as unknown as PrismaClient);

    await expect(repository.setDefaultForIdentity('identity-1', 'provider-2')).resolves.toBe('SET');
    expect(transactionClient.$queryRawUnsafe).toHaveBeenCalledWith(
      'SELECT pg_advisory_xact_lock(hashtext($1))::text AS acquired',
      'identity-1',
    );
    expect(aiProviderConfig.findFirst).toHaveBeenCalledOnce();
    expect(aiProviderConfig.updateMany).toHaveBeenCalledTimes(2);
  });

  it.each(['write failure', 'missing target'])(
    'rolls back clearing the old default on %s',
    async (failure) => {
      const persisted = { provider1: true, provider2: false };
      const prisma = {
        $transaction: vi.fn(async (callback) => {
          const working = { ...persisted };
          let updateCount = 0;
          const tx = {
            $queryRawUnsafe: vi.fn(async () => [{ acquired: true }]),
            aiProviderConfig: {
              findFirst: vi.fn(async () => ({ id: 'provider-2' })),
              updateMany: vi.fn(async () => {
                updateCount += 1;
                if (updateCount === 1) {
                  working.provider1 = false;
                  return { count: 1 };
                }
                if (failure === 'missing target') return { count: 0 };
                throw new Error('injected write failure');
              }),
            },
          };
          const result = await callback(tx);
          Object.assign(persisted, working);
          return result;
        }),
      };
      const repository = new AIProviderConfigPrismaRepository(prisma as unknown as PrismaClient);

      const result = repository.setDefaultForIdentity('identity-1', 'provider-2');
      if (failure === 'missing target') await expect(result).resolves.toBe('CONFLICT');
      else await expect(result).rejects.toThrow('injected write failure');
      expect(persisted).toEqual({ provider1: true, provider2: false });
    },
  );

  describe('ordinary metadata edits', () => {
    function repositoryFor(
      current: { id: string; version: number } | null,
      counts: number[] = [1],
    ) {
      let call = 0;
      const aiProviderConfig = {
        findFirst: vi.fn(async () => current),
        updateMany: vi.fn(async (_args: unknown) => ({ count: counts[call++] ?? 1 })),
      };
      const transactionClient = {
        aiProviderConfig,
        $queryRawUnsafe: vi.fn(async () => [{ acquired: true }]),
      };
      const prisma = {
        aiProviderConfig,
        $transaction: vi.fn(async (callback) => callback(transactionClient)),
      };
      return {
        repository: new AIProviderConfigPrismaRepository(prisma as unknown as PrismaClient),
        aiProviderConfig,
        transactionClient,
      };
    }

    it('writes only editable metadata under the observed version', async () => {
      const { repository, aiProviderConfig } = repositoryFor({ id: 'provider-1', version: 7 });
      const updatedAt = 1_760_000_000_000;

      await expect(
        repository.updateEditableFields({
          identityId: 'identity-1',
          id: 'provider-1',
          expectedVersion: 7,
          fields: { name: 'Renamed', isActive: true, isDefault: false },
          updatedAt,
        }),
      ).resolves.toBe('UPDATED');

      expect(aiProviderConfig.updateMany).toHaveBeenCalledOnce();
      const input = aiProviderConfig.updateMany.mock.calls[0]?.[0] as {
        where: Record<string, unknown>;
        data: Record<string, unknown>;
      };
      expect(input.where).toEqual({
        id: 'provider-1',
        identityId: 'identity-1',
        version: 7,
        deletedAt: null,
      });
      expect(input.data).toEqual({
        name: 'Renamed',
        isActive: true,
        isDefault: false,
        version: 8,
        updatedAt: new Date(updatedAt),
      });
      expect(input.data).not.toHaveProperty('baseUrl');
      expect(input.data).not.toHaveProperty('credentialRef');
      expect(input.data).not.toHaveProperty('defaultModel');
      expect(input.data).not.toHaveProperty('deletedAt');
    });

    it('reports a stale version as CONFLICT without writing', async () => {
      const { repository, aiProviderConfig } = repositoryFor({ id: 'provider-1', version: 8 });

      await expect(
        repository.updateEditableFields({
          identityId: 'identity-1',
          id: 'provider-1',
          expectedVersion: 7,
          fields: { name: 'Renamed', isActive: true, isDefault: false },
          updatedAt: 1_760_000_000_000,
        }),
      ).resolves.toBe('CONFLICT');

      expect(aiProviderConfig.updateMany).not.toHaveBeenCalled();
    });

    it('reports NOT_FOUND for a deleted or absent provider without resurrecting it', async () => {
      const { repository, aiProviderConfig } = repositoryFor(null);

      await expect(
        repository.updateEditableFields({
          identityId: 'identity-1',
          id: 'provider-1',
          expectedVersion: 7,
          fields: { name: 'Late rename', isActive: true, isDefault: true },
          updatedAt: 1_760_000_000_000,
        }),
      ).resolves.toBe('NOT_FOUND');

      expect(aiProviderConfig.updateMany).not.toHaveBeenCalled();
    });

    it('clears the previous default before promoting the edited provider', async () => {
      const { repository, aiProviderConfig, transactionClient } = repositoryFor(
        { id: 'provider-1', version: 7 },
        [1, 1],
      );

      await expect(
        repository.updateEditableFields({
          identityId: 'identity-1',
          id: 'provider-1',
          expectedVersion: 7,
          fields: { name: 'Primary', isActive: true, isDefault: true },
          updatedAt: 1_760_000_000_000,
        }),
      ).resolves.toBe('UPDATED');

      expect(transactionClient.$queryRawUnsafe).toHaveBeenCalledWith(
        'SELECT pg_advisory_xact_lock(hashtext($1))::text AS acquired',
        'identity-1',
      );
      expect(aiProviderConfig.updateMany.mock.calls[0]?.[0]).toMatchObject({
        where: {
          identityId: 'identity-1',
          id: { not: 'provider-1' },
          deletedAt: null,
          isDefault: true,
        },
        data: { isDefault: false, version: { increment: 1 } },
      });
      expect(aiProviderConfig.updateMany.mock.calls[1]?.[0]).toMatchObject({
        where: {
          id: 'provider-1',
          identityId: 'identity-1',
          version: 7,
          deletedAt: null,
        },
        data: { isDefault: true },
      });
    });
  });
});
