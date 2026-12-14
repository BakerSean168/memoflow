import { describe, expect, it, vi } from 'vitest';
import type { AIProviderConfigServerDTO } from '@memoflow/ai-contracts';
import type { IAIProviderConfigRepository } from '../../../../domain/repositories/i-ai-provider-config-repository';
import { UpdateAIProviderUseCase } from '../update-ai-provider.use-case';

const current: AIProviderConfigServerDTO = {
  id: 'provider-1' as AIProviderConfigServerDTO['id'],
  identityId: 'identity-1' as AIProviderConfigServerDTO['identityId'],
  name: 'Primary',
  providerDefinitionId: 'openai',
  baseUrl: 'https://example.com/v1',
  credentialRef: 'credential-1' as AIProviderConfigServerDTO['credentialRef'],
  defaultModel: 'model-1',
  isActive: true,
  isDefault: true,
  priority: 100,
  version: 1,
  createdAt: 1,
  updatedAt: 1,
  deletedAt: null,
};

function repository(outcome: 'UPDATED' | 'CONFLICT' | 'NOT_FOUND' = 'UPDATED') {
  return {
    findByIdForIdentity: vi.fn().mockResolvedValue(current),
    updateEditableFields: vi.fn().mockResolvedValue(outcome),
    // The retired full-row write stays on the stub only as a guard: the use case
    // must never reach for it.
    save: vi.fn(),
  } as unknown as IAIProviderConfigRepository;
}

describe('UpdateAIProviderUseCase field-level edit', () => {
  it('clears default when the configured provider is disabled', async () => {
    const repo = repository();

    const result = await new UpdateAIProviderUseCase(repo).execute('identity-1', 'provider-1', {
      isActive: false,
    });

    expect(repo.updateEditableFields).toHaveBeenCalledWith({
      identityId: 'identity-1',
      id: 'provider-1',
      expectedVersion: 1,
      fields: { name: 'Primary', isActive: false, isDefault: false },
      updatedAt: expect.any(Number),
    });
    expect((repo as unknown as { save?: unknown }).save).not.toHaveBeenCalled();
    expect(result.ok && result.data.isDefault).toBe(false);
  });

  it('does not replay a default selection on an ordinary rename', async () => {
    const repo = repository();
    const result = await new UpdateAIProviderUseCase(repo).execute('identity-1', 'provider-1', {
      name: 'Renamed',
    });

    expect(vi.mocked(repo.updateEditableFields).mock.calls[0]?.[0].fields).toEqual({
      name: 'Renamed',
      isActive: true,
    });
    expect(result.ok && result.data.isDefault).toBe(true);
  });

  it('writes only ordinary metadata under the observed version', async () => {
    const repo = repository();

    const result = await new UpdateAIProviderUseCase(repo).execute('identity-1', 'provider-1', {
      name: ' Renamed ',
      isDefault: true,
    });

    const call = vi.mocked(repo.updateEditableFields).mock.calls[0]?.[0];
    expect(call).toMatchObject({
      identityId: 'identity-1',
      id: 'provider-1',
      expectedVersion: 1,
      fields: { name: 'Renamed', isActive: true, isDefault: true },
    });
    expect(call).not.toHaveProperty('credentialRef');
    expect(call).not.toHaveProperty('baseUrl');
    expect(call).not.toHaveProperty('deletedAt');
    expect(result).toMatchObject({
      ok: true,
      data: {
        name: 'Renamed',
        baseUrl: current.baseUrl,
        credentialRef: current.credentialRef,
        defaultModel: current.defaultModel,
        version: 2,
        updatedAt: call?.updatedAt,
      },
    });
  });

  it('reports a version conflict instead of overwriting a newer provider state', async () => {
    const repo = repository('CONFLICT');

    const result = await new UpdateAIProviderUseCase(repo).execute('identity-1', 'provider-1', {
      name: 'Renamed',
    });

    expect(result).toMatchObject({ ok: false, error: { code: 'CONFLICT' } });
  });

  it('reports NOT_FOUND when the provider was deleted before the write', async () => {
    const repo = repository('NOT_FOUND');

    const result = await new UpdateAIProviderUseCase(repo).execute('identity-1', 'provider-1', {
      name: 'Late rename',
    });

    expect(result).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
  });

  it('does not write when the provider is already gone', async () => {
    const repo = repository();
    vi.mocked(repo.findByIdForIdentity).mockResolvedValueOnce(null);

    const result = await new UpdateAIProviderUseCase(repo).execute('identity-1', 'provider-1', {
      name: 'Late rename',
    });

    expect(result).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    expect(repo.updateEditableFields).not.toHaveBeenCalled();
  });
});
