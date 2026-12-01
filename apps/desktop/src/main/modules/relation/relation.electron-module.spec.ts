import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ipcMain } from 'electron';
import { RelationChannels } from '@memoflow/desktop-contracts';
import { fail, ok } from '@memoflow/transport-contracts/result';
import { LocalVaultRuntimeError } from '@memoflow/repository/electron';
import { createGoalKnowledgeElectronModule } from './relation.electron-module';
import {
  BindGoalKnowledgeNoteError,
  BindGoalKnowledgeNoteService,
} from './bind-goal-knowledge-note';

const LINK = {
  goalId: 'IGoalId_550e8400-e29b-41d4-a716-446655440000',
  knowledgeDocument: {
    knowledgeSpaceId: 'KnowledgeSpaceId_550e8400-e29b-41d4-a716-446655440091',
    documentId: 'kdoc_550e8400-e29b-41d4-a716-446655440090',
  },
};
const handlers = new Map<string, (...args: unknown[]) => unknown>();

beforeEach(() => {
  handlers.clear();
  vi.mocked(ipcMain.handle).mockImplementation((channel, handler) => {
    handlers.set(channel, handler as (...args: unknown[]) => unknown);
  });
  vi.mocked(ipcMain.removeHandler).mockImplementation((channel) => handlers.delete(channel));
});

describe('GoalKnowledge Electron module', () => {
  it('binds all four typed operations to authenticated identity', async () => {
    const relation = { relationId: 'rel-1', ...LINK, createdAt: 1 };
    const service = {
      link: vi.fn().mockResolvedValue(relation),
      unlink: vi.fn().mockResolvedValue(true),
      listForGoal: vi.fn().mockResolvedValue([relation]),
      listGoalsForKnowledge: vi.fn().mockResolvedValue([relation]),
    };
    const module = createGoalKnowledgeElectronModule({ service: service as never });
    module.register({
      db: {} as never,
      auth: { requireRequestContext: vi.fn().mockResolvedValue({ identityId: 'identity-1' }) },
    });
    expect(await handlers.get(RelationChannels.GOAL_KNOWLEDGE_LINK)?.({}, LINK)).toMatchObject({
      ok: true,
    });
    expect(
      await handlers.get(RelationChannels.GOAL_KNOWLEDGE_LIST)?.({}, { goalId: LINK.goalId }),
    ).toMatchObject({ ok: true });
    expect(
      await handlers.get(RelationChannels.GOAL_KNOWLEDGE_REVERSE_LIST)?.(
        {},
        { knowledgeDocument: LINK.knowledgeDocument },
      ),
    ).toMatchObject({ ok: true });
    expect(await handlers.get(RelationChannels.GOAL_KNOWLEDGE_UNLINK)?.({}, LINK)).toMatchObject({
      ok: true,
      data: { unlinked: true },
    });
    expect(service.link).toHaveBeenCalledWith('identity-1', LINK);
    module.destroy?.();
    expect(handlers.size).toBe(0);
  });

  it('rejects path-derived note identities before the service', async () => {
    const service = {
      link: vi.fn(),
      unlink: vi.fn(),
      listForGoal: vi.fn(),
      listGoalsForKnowledge: vi.fn(),
    };
    const module = createGoalKnowledgeElectronModule({ service: service as never });
    module.register({
      db: {} as never,
      auth: { requireRequestContext: vi.fn().mockResolvedValue({ identityId: 'identity-1' }) },
    });
    const result = await handlers.get(RelationChannels.GOAL_KNOWLEDGE_LINK)?.(
      {},
      {
        ...LINK,
        knowledgeDocument: { ...LINK.knowledgeDocument, documentId: 'notes/interview.md' },
      },
    );
    expect(result).toMatchObject({ ok: false, error: { code: 'VALIDATION_ERROR' } });
    expect(service.link).not.toHaveBeenCalled();
  });
});

const CANDIDATE = {
  bindingId: 'LocalVaultBindingId_550e8400-e29b-41d4-a716-446655440010',
  relativePath: 'notes/Plain.md',
  contentHash: 'a'.repeat(64),
};
const BIND = { goalId: LINK.goalId, candidate: CANDIDATE, requestId: 'bind-1' };
const BOUND = {
  status: 'linked' as const,
  documentId: 'kdoc_550e8400-e29b-41d4-a716-446655440090',
  relationId: 'rel-1',
  markerCreated: true,
  knowledgeDocument: {
    knowledgeSpaceId: LINK.knowledgeDocument.knowledgeSpaceId,
    documentId: LINK.knowledgeDocument.documentId,
  },
  retryable: false,
};

describe('GoalKnowledge note binding transport', () => {
  it('routes the one binding command and keeps conflict and permission codes', async () => {
    const bind = vi.fn(async () => BOUND);
    const service = {
      link: vi.fn(),
      unlink: vi.fn(),
      listForGoal: vi.fn(),
      listGoalsForKnowledge: vi.fn(),
    };
    const module = createGoalKnowledgeElectronModule({
      service: service as never,
      bindGoalKnowledgeNote: bind,
    });
    module.register({
      db: {} as never,
      auth: { requireRequestContext: vi.fn().mockResolvedValue({ identityId: 'identity-1' }) },
    });

    expect(await handlers.get(RelationChannels.GOAL_KNOWLEDGE_BIND)?.({}, BIND)).toMatchObject({
      ok: true,
      data: { status: 'linked', relationId: 'rel-1' },
    });
    expect(bind).toHaveBeenCalledWith('identity-1', BIND);

    bind.mockRejectedValueOnce(new BindGoalKnowledgeNoteError('CONFLICT', 'Stale note'));
    expect(await handlers.get(RelationChannels.GOAL_KNOWLEDGE_BIND)?.({}, BIND)).toMatchObject({
      ok: false,
      error: { code: 'CONFLICT', message: 'Stale note' },
    });

    bind.mockRejectedValueOnce(new LocalVaultRuntimeError('FORBIDDEN', 'Not writable'));
    expect(await handlers.get(RelationChannels.GOAL_KNOWLEDGE_BIND)?.({}, BIND)).toMatchObject({
      ok: false,
      error: { code: 'FORBIDDEN' },
    });

    expect(
      await handlers.get(RelationChannels.GOAL_KNOWLEDGE_BIND)?.(
        {},
        {
          ...BIND,
          candidate: { ...CANDIDATE, relativePath: '../escape.md' },
        },
      ),
    ).toMatchObject({ ok: false, error: { code: 'VALIDATION_ERROR' } });
    module.destroy?.();
  });

  it('reports the binding command as unavailable when the host composes none', async () => {
    const module = createGoalKnowledgeElectronModule({
      service: {
        link: vi.fn(),
        unlink: vi.fn(),
        listForGoal: vi.fn(),
        listGoalsForKnowledge: vi.fn(),
      } as never,
    });
    module.register({
      db: {} as never,
      auth: { requireRequestContext: vi.fn().mockResolvedValue({ identityId: 'identity-1' }) },
    });
    expect(await handlers.get(RelationChannels.GOAL_KNOWLEDGE_BIND)?.({}, BIND)).toMatchObject({
      ok: false,
      error: { code: 'SERVICE_UNAVAILABLE' },
    });
    module.destroy?.();
  });
});

describe('BindGoalKnowledgeNoteService', () => {
  const BINDING = {
    id: CANDIDATE.bindingId,
    knowledgeSpaceId: LINK.knowledgeDocument.knowledgeSpaceId,
  };
  const IDENTITY = {
    bindingId: CANDIDATE.bindingId,
    relativePath: CANDIDATE.relativePath,
    documentId: LINK.knowledgeDocument.documentId,
    contentHash: 'b'.repeat(64),
    created: true,
  };

  function deps(
    overrides: {
      goal?: unknown;
      binding?: unknown;
      identity?: unknown;
      link?: unknown;
    } = {},
  ) {
    return {
      goals: { getGoal: vi.fn(async () => overrides.goal ?? ok({ id: LINK.goalId })) },
      vault: {
        getBinding: vi.fn(async () => overrides.binding ?? { binding: BINDING }),
        ensureStableDocumentIdentity: vi.fn(async () => overrides.identity ?? IDENTITY),
        findNoteById: vi.fn(async () => ({ binding: BINDING, note: {} })),
      },
      link: vi.fn(async () => overrides.link ?? { relationId: 'rel-1', ...LINK, createdAt: 1 }),
    };
  }

  it('writes the edge with the real stable ref after the marker exists', async () => {
    const d = deps();
    const service = new BindGoalKnowledgeNoteService(d as never);
    const result = await service.bind('identity-1', BIND as never);

    expect(result).toMatchObject({
      status: 'linked',
      relationId: 'rel-1',
      markerCreated: true,
      retryable: false,
      documentId: LINK.knowledgeDocument.documentId,
    });
    expect(d.vault.ensureStableDocumentIdentity).toHaveBeenCalledWith({
      bindingId: CANDIDATE.bindingId,
      relativePath: CANDIDATE.relativePath,
      expectedContentHash: CANDIDATE.contentHash,
    });
    expect(d.link).toHaveBeenCalledWith('identity-1', {
      goalId: LINK.goalId,
      knowledgeDocument: {
        knowledgeSpaceId: LINK.knowledgeDocument.knowledgeSpaceId,
        documentId: LINK.knowledgeDocument.documentId,
      },
    });
  });

  it('never writes an edge when identity fails', async () => {
    const d = deps({
      identity: new LocalVaultRuntimeError('CONFLICT', 'The note changed since it was read'),
    });
    d.vault.ensureStableDocumentIdentity = vi.fn(async () => {
      throw new LocalVaultRuntimeError('CONFLICT', 'The note changed since it was read');
    });
    const service = new BindGoalKnowledgeNoteService(d as never);

    await expect(service.bind('identity-1', BIND as never)).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    expect(d.link).not.toHaveBeenCalled();
  });

  it('returns a retryable partial state when only the edge write fails', async () => {
    const d = deps();
    d.link = vi.fn(async () => {
      throw new Error('relations unavailable');
    });
    const service = new BindGoalKnowledgeNoteService(d as never);

    await expect(service.bind('identity-1', BIND as never)).resolves.toMatchObject({
      status: 'partial',
      relationId: null,
      markerCreated: true,
      retryable: true,
    });
  });

  it('retries the edge after a partial binding without minting a second id', async () => {
    const d = deps();
    d.link = vi
      .fn()
      .mockRejectedValueOnce(new Error('relations unavailable'))
      .mockResolvedValueOnce({ relationId: 'rel-1', ...LINK, createdAt: 1 });
    const service = new BindGoalKnowledgeNoteService(d as never);

    await expect(service.bind('identity-1', BIND as never)).resolves.toMatchObject({
      status: 'partial',
      retryable: true,
      documentId: LINK.knowledgeDocument.documentId,
    });
    await expect(service.bind('identity-1', BIND as never)).resolves.toMatchObject({
      status: 'linked',
      relationId: 'rel-1',
      documentId: LINK.knowledgeDocument.documentId,
    });
    expect(d.vault.ensureStableDocumentIdentity).toHaveBeenCalledTimes(2);
    expect(d.link).toHaveBeenCalledTimes(2);
  });

  it('replays one request id and rejects reuse for a different note', async () => {
    const d = deps();
    const service = new BindGoalKnowledgeNoteService(d as never);
    const first = await service.bind('identity-1', BIND as never);
    const replay = await service.bind('identity-1', BIND as never);

    expect(replay).toEqual(first);
    expect(d.link).toHaveBeenCalledTimes(1);
    await expect(
      service.bind('identity-1', {
        ...BIND,
        candidate: { ...CANDIDATE, relativePath: 'notes/Other.md' },
      } as never),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(d.link).toHaveBeenCalledTimes(1);
  });

  it('refuses a foreign binding or a goal outside the identity before any write', async () => {
    const foreign = deps();
    foreign.vault.getBinding = vi.fn(async () => ({
      binding: { ...BINDING, id: 'LocalVaultBindingId_other' },
    }));
    const foreignService = new BindGoalKnowledgeNoteService(foreign as never);
    await expect(foreignService.bind('identity-1', BIND as never)).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    expect(foreign.vault.ensureStableDocumentIdentity).not.toHaveBeenCalled();

    const unowned = deps({ goal: fail({ code: 'NOT_FOUND', message: 'missing' }) });
    const unownedService = new BindGoalKnowledgeNoteService(unowned as never);
    await expect(unownedService.bind('identity-1', BIND as never)).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });
    expect(unowned.vault.ensureStableDocumentIdentity).not.toHaveBeenCalled();
  });
});

describe('binding a discovered Vault note end to end', () => {
  it('creates one natural-key edge, reuses the marker and keeps bytes otherwise intact', async () => {
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const { createHash } = await import('node:crypto');
    const { LocalVaultRuntime } = await import('@memoflow/repository/electron');
    const { GoalKnowledgeService } = await import('@memoflow/relation');

    const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'memoflow-bind-e2e-'));
    try {
      const vault = path.join(root, 'Vault');
      const notePath = path.join(vault, 'notes/Plain.md');
      const original = '---\ntitle: Plain\n---\n\n# Body\n';
      await fs.promises.mkdir(path.dirname(notePath), { recursive: true });
      await fs.promises.writeFile(notePath, original, 'utf8');
      const runtime = new LocalVaultRuntime({
        bindingFilePath: path.join(root, 'profile/binding.json'),
        writeLedgerFilePath: path.join(root, 'profile/ledger.json'),
        localProfileId: 'p_e2e',
        platform: {
          selectDirectory: async () => vault,
          openExternal: async () => undefined,
        },
        now: () => 1,
      });
      const snapshot = await runtime.selectVault();
      const collection = await runtime.listKnowledgeNotes();
      expect(collection.items).toMatchObject([
        { relativePath: 'notes/Plain.md', documentId: null },
      ]);

      type Row = {
        id: string;
        identityId: string;
        subject: { type: string; id: string };
        relationType: string;
        object: { type: string; id: string };
        createdAt: number;
      };
      const rows: Row[] = [];
      const relations = {
        add: async (input: Omit<Row, 'id' | 'createdAt'>) => {
          const existing = rows.find(
            (row) =>
              row.identityId === input.identityId &&
              row.subject.type === input.subject.type &&
              row.subject.id === input.subject.id &&
              row.relationType === input.relationType &&
              row.object.type === input.object.type &&
              row.object.id === input.object.id,
          );
          if (existing) return existing;
          const row = { id: `rel-${rows.length + 1}`, ...input, createdAt: 1 };
          rows.push(row);
          return row;
        },
      };
      const resolver = {
        resolve: async (_identityId: string, documentId: string) => {
          const match = await runtime.findNoteById(documentId as never);
          return match ? { knowledgeSpaceId: match.binding.knowledgeSpaceId, documentId } : null;
        },
      };
      const linkService = new GoalKnowledgeService(relations as never, resolver as never);
      const binder = new BindGoalKnowledgeNoteService({
        goals: { getGoal: async () => ok({ id: LINK.goalId }) },
        vault: runtime,
        link: (identityId, request) => linkService.link(identityId, request),
      });
      const candidate = {
        bindingId: snapshot!.binding.id,
        relativePath: 'notes/Plain.md',
        contentHash: createHash('sha256').update(original).digest('hex'),
      };
      const request = { goalId: LINK.goalId, candidate, requestId: 'e2e-1' };

      const first = await binder.bind('identity-1', request as never);
      expect(first).toMatchObject({ status: 'linked', markerCreated: true });
      expect(rows).toHaveLength(1);
      const afterFirst = await fs.promises.readFile(notePath, 'utf8');
      expect(afterFirst).toBe(original.replace('---\n', `---\nmemoflow_id: ${first.documentId}\n`));

      const afterHash = createHash('sha256').update(afterFirst).digest('hex');
      const retried = await binder.bind('identity-1', {
        ...request,
        candidate: { ...candidate, contentHash: afterHash },
        requestId: 'e2e-2',
      } as never);
      expect(retried).toMatchObject({
        status: 'linked',
        documentId: first.documentId,
        markerCreated: false,
      });
      expect(rows).toHaveLength(1);

      const secondGoal = await binder.bind('identity-1', {
        goalId: 'IGoalId_550e8400-e29b-41d4-a716-446655440001',
        candidate: { ...candidate, contentHash: afterHash },
        requestId: 'e2e-3',
      } as never);
      expect(secondGoal.documentId).toBe(first.documentId);
      expect(rows).toHaveLength(2);
      expect(await fs.promises.readFile(notePath, 'utf8')).toBe(afterFirst);
      expect((await fs.promises.readFile(notePath, 'utf8')).match(/memoflow_id:/g)).toHaveLength(1);

      await expect(
        binder.bind('identity-1', {
          ...request,
          candidate: { ...candidate, contentHash: 'f'.repeat(64) },
          requestId: 'e2e-stale',
        } as never),
      ).rejects.toMatchObject({ code: 'CONFLICT' });
      expect(rows).toHaveLength(2);
    } finally {
      await fs.promises.rm(root, { recursive: true, force: true });
    }
  });
});
