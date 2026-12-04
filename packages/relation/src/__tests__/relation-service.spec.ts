import { describe, expect, it, vi } from 'vitest';
import { SubjectRefSchema } from '@memoflow/relation-contracts';
import type { RelationRepository } from '../domain/relation-repository';
import { RelationService } from '../application/relation-service';

const GOAL_REF = SubjectRefSchema.options[1].parse({
  type: 'goal',
  id: 'IGoalId_550e8400-e29b-41d4-a716-446655440000',
});
const NOTE_REF = SubjectRefSchema.options[0].parse({
  type: 'note',
  id: 'kdoc_550e8400-e29b-41d4-a716-446655440090',
});

function repository(): RelationRepository {
  return {
    add: vi.fn(async (input) => ({
      id: 'relation-1',
      subject: input.subject,
      relationType: input.relationType,
      object: input.object,
      createdAt: 1,
    })),
    deleteById: vi.fn(async () => true),
    deleteExact: vi.fn(async () => true),
    deleteAllForEntity: vi.fn(async () => 1),
    findBySubject: vi.fn(async () => []),
    findPageBySubject: vi.fn(async (query) => ({
      items: [],
      total: 0,
      limit: query.limit,
      offset: query.offset,
    })),
    findByObject: vi.fn(async () => []),
  };
}

describe('RelationService', () => {
  it('rejects path-derived note ids before persistence', async () => {
    const repo = repository();
    const service = new RelationService(repo);
    expect(() =>
      service.add('identity-1', {
        subject: GOAL_REF,
        relationType: 'related',
        object: { type: 'note', id: 'notes/interview.md' as never },
      }),
    ).toThrow();
    expect(repo.add).not.toHaveBeenCalled();
  });

  it('preserves the stable note id and identity ownership', async () => {
    const repo = repository();
    const service = new RelationService(repo);
    await service.add('identity-1', {
      subject: GOAL_REF,
      relationType: 'related',
      object: NOTE_REF,
    });
    expect(repo.add).toHaveBeenCalledWith(
      expect.objectContaining({ identityId: 'identity-1', object: NOTE_REF }),
    );
  });
});

describe('external subject identity', () => {
  it('establishes and queries a goal to external relation without impersonating a note', async () => {
    const external = SubjectRefSchema.parse({
      type: 'external',
      pluginId: 'demo.plugin',
      datasetId: 'body',
      objectType: 'assessment',
      objectId: 'one',
    });
    const repo = repository();
    const service = new RelationService(repo);
    const edge = await service.add('identity-1', {
      subject: GOAL_REF,
      object: external,
      relationType: 'related',
    });
    vi.mocked(repo.findBySubject).mockResolvedValue([edge]);
    vi.mocked(repo.findByObject).mockResolvedValue([edge]);
    expect(await service.forward('identity-1', GOAL_REF)).toEqual([edge]);
    expect(await service.reverse('identity-1', external)).toEqual([edge]);
    expect(
      SubjectRefSchema.safeParse({ type: 'note', id: 'plugin://demo.plugin/one' }).success,
    ).toBe(false);
  });
});

it('requires adoption for a note without identity before writing storage', () => {
  const repo = repository();
  const service = new RelationService(repo);
  expect(() =>
    service.add('identity-1', {
      subject: GOAL_REF,
      relationType: 'related',
      object: { type: 'note', id: null } as never,
    }),
  ).toThrow(expect.objectContaining({ code: 'KNOWLEDGE_DOCUMENT_ID_REQUIRED' }));
  expect(repo.add).not.toHaveBeenCalled();
});
