import { describe, expect, it } from 'vitest';
import type { AIProviderConfigServerDTO } from '@memoflow/ai-contracts';
import { AIProviderConfigMemoryRepository } from '../ai-provider-config-memory.repository';

function provider(overrides: Partial<AIProviderConfigServerDTO> = {}): AIProviderConfigServerDTO {
  return {
    id: 'provider-1' as AIProviderConfigServerDTO['id'],
    identityId: 'identity-1' as AIProviderConfigServerDTO['identityId'],
    name: 'Main',
    providerDefinitionId: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    credentialRef: 'credential-test',
    defaultModel: 'gpt-4o-mini',
    isActive: true,
    isDefault: true,
    priority: 100,
    version: 1,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    deletedAt: null,
    ...overrides,
  };
}

describe('AIProviderConfigMemoryRepository ownership', () => {
  it('returns null for foreign identity reads and refuses cross-identity edits and deletes', async () => {
    const repo = new AIProviderConfigMemoryRepository();
    repo.seed([provider()]);

    await expect(repo.findByIdForIdentity('identity-other', 'provider-1')).resolves.toBeNull();
    await expect(repo.findByIdForIdentity('identity-1', 'provider-1')).resolves.toMatchObject({
      name: 'Main',
    });

    await expect(
      repo.updateEditableFields({
        identityId: 'identity-other',
        id: 'provider-1',
        expectedVersion: 1,
        fields: { name: 'Hijacked', isActive: true, isDefault: true },
        updatedAt: Date.now(),
      }),
    ).resolves.toBe('NOT_FOUND');
    await expect(repo.delete('identity-other', 'provider-1')).rejects.toThrow(/current identity/);
    await expect(repo.delete('identity-1', 'provider-1')).resolves.toBeUndefined();
    await expect(repo.findByIdForIdentity('identity-1', 'provider-1')).resolves.toBeNull();
  });

  it('uses explicit default selection for the first configured provider', async () => {
    const repo = new AIProviderConfigMemoryRepository();
    repo.seed([provider({ isDefault: false })]);

    await expect(repo.findDefaultByIdentityId('identity-1')).resolves.toBeNull();
  });

  it('serializes concurrent default selections and preserves one authoritative default', async () => {
    const repo = new AIProviderConfigMemoryRepository();
    repo.seed([
      provider({ id: 'provider-1' as AIProviderConfigServerDTO['id'], isDefault: false }),
      provider({ id: 'provider-2' as AIProviderConfigServerDTO['id'], isDefault: false }),
    ]);

    const outcomes = await Promise.all([
      repo.setDefaultForIdentity('identity-1', 'provider-1'),
      repo.setDefaultForIdentity('identity-1', 'provider-2'),
    ]);

    expect(outcomes).toEqual(['SET', 'SET']);
    const providers = await repo.findByIdentityId('identity-1');
    expect(providers.filter(({ isDefault }) => isDefault)).toHaveLength(1);
  });

  it('keeps one authoritative default when an ordinary edit promotes a provider', async () => {
    const repo = new AIProviderConfigMemoryRepository();
    repo.seed([
      provider({ id: 'provider-1' as AIProviderConfigServerDTO['id'] }),
      provider({ id: 'provider-2' as AIProviderConfigServerDTO['id'], isDefault: false }),
    ]);

    await expect(
      repo.updateEditableFields({
        identityId: 'identity-1',
        id: 'provider-2',
        expectedVersion: 1,
        fields: { name: 'provider-2', isActive: true, isDefault: true },
        updatedAt: Date.now(),
      }),
    ).resolves.toBe('UPDATED');

    const providers = await repo.findByIdentityId('identity-1');
    expect(providers.filter(({ isDefault }) => isDefault)).toHaveLength(1);
    expect(providers.find(({ id }) => id === 'provider-2')?.isDefault).toBe(true);
  });

  it('invalidates a stale rename only for the displaced default', async () => {
    const repo = new AIProviderConfigMemoryRepository();
    const previous = provider();
    repo.seed([
      previous,
      provider({ id: 'provider-2' as AIProviderConfigServerDTO['id'], isDefault: false }),
      provider({ id: 'provider-3' as AIProviderConfigServerDTO['id'], isDefault: false }),
    ]);

    await repo.setDefaultForIdentity('identity-1', 'provider-2');
    expect(previous).toMatchObject({ isDefault: true, version: 1 });
    await expect(
      repo.updateEditableFields({
        identityId: 'identity-1',
        id: 'provider-1',
        expectedVersion: previous.version,
        fields: { name: 'Late rename', isActive: true },
        updatedAt: Date.now(),
      }),
    ).resolves.toBe('CONFLICT');
    expect(await repo.findByIdForIdentity('identity-1', 'provider-1')).toMatchObject({
      version: 2,
      isDefault: false,
    });
    expect(await repo.findByIdForIdentity('identity-1', 'provider-3')).toMatchObject({
      version: 1,
      isDefault: false,
    });
    expect(await repo.findDefaultByIdentityId('identity-1')).toMatchObject({ id: 'provider-2' });
  });

  it('does not silently promote another provider when the default is deleted', async () => {
    const repo = new AIProviderConfigMemoryRepository();
    repo.seed([
      provider({ id: 'provider-1' as AIProviderConfigServerDTO['id'] }),
      provider({ id: 'provider-2' as AIProviderConfigServerDTO['id'], isDefault: false }),
    ]);

    await repo.delete('identity-1', 'provider-1');

    await expect(repo.findDefaultByIdentityId('identity-1')).resolves.toBeNull();
  });
});
