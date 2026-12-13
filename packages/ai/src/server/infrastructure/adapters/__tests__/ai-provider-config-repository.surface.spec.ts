/**
 * Provider config repository surface (stage-6 residual 169):
 * Host path only uses updateEditableFields/findByIdForIdentity/findByIdentityId/
 * findDefaultByIdentityId/delete/setDefaultForIdentity — no bare findById and no
 * unrestricted full-row write.
 */
import { describe, expect, it } from 'vitest';
import { AIProviderConfigMemoryRepository } from '../memory/ai-provider-config-memory.repository';
import type { IAIProviderConfigRepository } from '../../../domain';

describe('AIProviderConfigRepository surface', () => {
  it('memory adapter implements only the wired repository methods', () => {
    const repo: AIProviderConfigMemoryRepository = new AIProviderConfigMemoryRepository();
    expect(typeof repo.updateEditableFields).toBe('function');
    expect(typeof repo.findByIdForIdentity).toBe('function');
    expect(typeof repo.findByIdentityId).toBe('function');
    expect(typeof repo.findDefaultByIdentityId).toBe('function');
    expect(typeof repo.delete).toBe('function');
    expect(typeof repo.setDefaultForIdentity).toBe('function');
    expect((repo as { findById?: unknown }).findById).toBeUndefined();
    expect((repo as { findByIdentityIdAndName?: unknown }).findByIdentityIdAndName).toBeUndefined();
    expect((repo as { exists?: unknown }).exists).toBeUndefined();
    // The contract exposes no unrestricted full-row write: connection material
    // and the soft-delete marker belong to the replacement and delete
    // transactions only.
    expect((repo as { save?: unknown }).save).toBeUndefined();
    const wired: IAIProviderConfigRepository = repo;
    expect(typeof wired.updateEditableFields).toBe('function');
  });
});
