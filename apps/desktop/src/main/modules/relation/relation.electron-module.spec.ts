import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ipcMain } from 'electron';
import { RelationChannels } from '@memoflow/desktop-contracts';
import { fail, ok } from '@memoflow/transport-contracts/result';
import {
  GoalKnowledgeService,
  KnowledgeSubjectLinkService,
  RelationService,
  type RelationRepository,
} from '@memoflow/relation';
import {
  subjectFromStorage,
  subjectStorageId,
  type RelationDTO,
  type RelationType,
  type SubjectRef,
  type SubjectType,
} from '@memoflow/relation-contracts';
import { LocalVaultRuntime, LocalVaultRuntimeError } from '@memoflow/repository/electron';
import { createGoalKnowledgeHttpClient } from '@memoflow/relation/client';
import { createGoalKnowledgeElectronModule } from './relation.electron-module';
import { LocalVaultKnowledgeDocumentRefResolver } from './local-vault-knowledge-document-ref.resolver';
import { createKnowledgeCapabilityFacade } from '../../plugins/knowledge-capability-facade';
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

      // A note that opens with a horizontal rule keeps its body: the marker is
      // prepended as a complete block instead of opening one that swallows it.
      const ruleNote = '---\n\n# Rule\n\nBody after the horizontal rule.\n';
      const rulePath = path.join(vault, 'notes/Rule.md');
      await fs.promises.writeFile(rulePath, ruleNote, 'utf8');
      const ruleBound = await binder.bind('identity-1', {
        goalId: LINK.goalId,
        candidate: {
          ...candidate,
          relativePath: 'notes/Rule.md',
          contentHash: createHash('sha256').update(ruleNote).digest('hex'),
        },
        requestId: 'e2e-rule',
      } as never);
      expect(ruleBound).toMatchObject({ status: 'linked', markerCreated: true });
      expect(await fs.promises.readFile(rulePath, 'utf8')).toBe(
        `---\nmemoflow_id: ${ruleBound.documentId}\n---\n\n${ruleNote}`,
      );
      expect(rows).toHaveLength(3);
    } finally {
      await fs.promises.rm(root, { recursive: true, force: true });
    }
  });
});

/**
 * In-memory Relation adapter that still round-trips through the real
 * `subjectStorageId`/`subjectFromStorage` codec, so external identities are
 * persisted and parsed exactly as the production adapters do.
 */
function memoryRelationRepository() {
  type Row = {
    id: string;
    identityId: string;
    subjectType: string;
    subjectId: string;
    relationType: RelationType;
    objectType: string;
    objectId: string;
    createdAt: number;
  };
  const rows: Row[] = [];
  const key = (row: Omit<Row, 'id' | 'createdAt'>) =>
    [
      row.identityId,
      row.subjectType,
      row.subjectId,
      row.relationType,
      row.objectType,
      row.objectId,
    ].join('\u0000');
  const toDTO = (row: Row): RelationDTO => ({
    id: row.id,
    subject: subjectFromStorage(row.subjectType, row.subjectId),
    relationType: row.relationType,
    object: subjectFromStorage(row.objectType, row.objectId),
    createdAt: row.createdAt,
  });
  const column = (subject: SubjectRef) => ({
    type: subject.type as SubjectType,
    id: subjectStorageId(subject),
  });
  const matches = (row: Row, subject: SubjectRef) => {
    const { type, id } = column(subject);
    return row.subjectType === type && row.subjectId === id;
  };
  const repository: RelationRepository = {
    async add(input) {
      const subject = column(input.subject);
      const object = column(input.object);
      const candidate = {
        identityId: input.identityId,
        subjectType: subject.type,
        subjectId: subject.id,
        relationType: input.relationType,
        objectType: object.type,
        objectId: object.id,
      };
      const existing = rows.find((row) => key(row) === key(candidate));
      if (existing) return toDTO(existing);
      const row: Row = { id: `rel-${rows.length + 1}`, createdAt: 1, ...candidate };
      rows.push(row);
      return toDTO(row);
    },
    async deleteById(identityId, relationId) {
      const index = rows.findIndex((row) => row.identityId === identityId && row.id === relationId);
      if (index < 0) return false;
      rows.splice(index, 1);
      return true;
    },
    async deleteExact(input) {
      const target = key({
        identityId: input.identityId,
        subjectType: input.subject.type,
        subjectId: subjectStorageId(input.subject),
        relationType: input.relationType,
        objectType: input.object.type,
        objectId: subjectStorageId(input.object),
      });
      const index = rows.findIndex((row) => key(row) === target);
      if (index < 0) return false;
      rows.splice(index, 1);
      return true;
    },
    async deleteAllForEntity(identityId, entity) {
      const before = rows.length;
      for (let index = rows.length - 1; index >= 0; index--) {
        const row = rows[index]!;
        if (row.identityId === identityId && matches(row, entity)) rows.splice(index, 1);
      }
      return before - rows.length;
    },
    async findBySubject(identityId, subject) {
      return rows
        .filter((row) => row.identityId === identityId && matches(row, subject))
        .map(toDTO);
    },
    async findPageBySubject(query) {
      const filtered = rows.filter(
        (row) =>
          row.identityId === query.identityId &&
          matches(row, query.subject) &&
          (!query.relationType || row.relationType === query.relationType) &&
          (!query.objectType || row.objectType === query.objectType),
      );
      return {
        items: filtered.slice(query.offset, query.offset + query.limit).map(toDTO),
        total: filtered.length,
        limit: query.limit,
        offset: query.offset,
      };
    },
    async findByObject(identityId, object) {
      const { type, id } = column(object);
      return rows
        .filter(
          (row) => row.identityId === identityId && row.objectType === type && row.objectId === id,
        )
        .map(toDTO);
    },
  };
  return { repository, rows };
}

const LINKED_GOAL_ID = LINK.goalId;

describe('Goal ↔ Knowledge link read across the Local Vault boundary', () => {
  it('resolves both directions, keeps a deleted Goal as a tombstone and matches the IPC surface', async () => {
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');

    const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'memoflow-goal-knowledge-'));
    try {
      const vault = path.join(root, 'Vault');
      await fs.promises.mkdir(vault, { recursive: true });
      const runtime = new LocalVaultRuntime({
        bindingFilePath: path.join(root, 'profile/binding.json'),
        writeLedgerFilePath: path.join(root, 'profile/ledger.json'),
        localProfileId: 'p_links',
        platform: {
          selectDirectory: async () => vault,
          openExternal: async () => undefined,
        },
        now: () => 1,
      });
      await runtime.selectVault();

      // S4 slice 1 carrier: a report saved through the Knowledge capability.
      const report = await createKnowledgeCapabilityFacade(runtime, new Set()).saveReport({
        requestId: 'report-1',
        title: 'Weekly review',
        contentMarkdown: '# Weekly review\n\n- one\n',
      });
      const reportPath = 'notes/Weekly review.md';
      expect(await fs.promises.readFile(path.join(vault, reportPath), 'utf8')).toContain(
        '# Weekly review',
      );

      // Acceptance ③: the file tree lists the saved note immediately (no index lag).
      const tree = await runtime.listKnowledgeNotes({ limit: 100 });
      expect(tree.items).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            relativePath: reportPath,
            documentId: report.documentId,
          }),
        ]),
      );

      // Acceptance ①: a consumer reads the selected note through the capability and
      // gets the complete documentRef plus the source path it cites.
      const reader = createKnowledgeCapabilityFacade(runtime, new Set([report.documentId]));
      const read = await reader.readSelected({ relativePath: reportPath });
      expect(read.documentRef).toEqual(report);
      expect(read.relativePath).toBe(reportPath);
      expect(read.contentMarkdown).toContain('# Weekly review');

      // Web boundary: the note-side relation read is unavailable, never an empty success.
      const web = createGoalKnowledgeHttpClient({} as never);
      await expect(
        web.listKnowledgeSubjectLinks({ knowledgeDocument: report }),
      ).resolves.toMatchObject({ ok: false, error: { code: 'SERVICE_UNAVAILABLE' } });
      await expect(
        web.bindGoalKnowledgeNote({ relativePath: reportPath } as never),
      ).resolves.toMatchObject({ ok: false, error: { code: 'SERVICE_UNAVAILABLE' } });

      const { repository } = memoryRelationRepository();
      const knowledgeResolver = new LocalVaultKnowledgeDocumentRefResolver(runtime);
      const goalLinks = new GoalKnowledgeService(repository, knowledgeResolver);
      await goalLinks.link('identity-1', {
        goalId: LINKED_GOAL_ID,
        knowledgeDocument: report,
      } as never);

      // Goal → Knowledge: the durable edge resolves to the current note.
      const forGoal = await goalLinks.listForGoal('identity-1', {
        goalId: LINKED_GOAL_ID,
      } as never);
      expect(forGoal).toHaveLength(1);
      expect(forGoal[0]!.knowledgeDocument.documentId).toBe(report.documentId);
      expect(forGoal[0]!.knowledgeDocument.knowledgeSpaceId).toBe(report.knowledgeSpaceId);

      // External plugin object → the same report note, through the real relation service.
      const external: SubjectRef = {
        type: 'external',
        pluginId: 'bodysense.body',
        datasetId: 'bodysense.body',
        objectType: 'report',
        objectId: 'report-1',
      };
      await new RelationService(repository).add('identity-1', {
        subject: external,
        relationType: 'related',
        object: { type: 'note', id: report.documentId },
      });

      const goals = new Map<string, { title: string }>([[LINKED_GOAL_ID, { title: 'Ship S4' }]]);
      const task = {
        type: 'task' as const,
        id: 'ITaskPlanId_00000000-0000-4000-8000-000000000042' as never,
      };
      await new RelationService(repository).add('identity-1', {
        subject: task,
        relationType: 'related',
        object: { type: 'note', id: report.documentId },
      });
      const resolveTask = vi.fn(
        async (_identityId: string, _id: string): Promise<{ title: string } | null> => ({
          title: 'Write tests',
        }),
      );
      const subjects = new KnowledgeSubjectLinkService(
        repository,
        knowledgeResolver,
        {
          resolve: async (_identityId, goalId) => goals.get(String(goalId)) ?? null,
        },
        { resolve: resolveTask },
      );

      // Knowledge → Goal and Knowledge → external, from one note-side read.
      const links = await subjects.listForKnowledge('identity-1', {
        knowledgeDocument: report,
      });
      expect(links).toHaveLength(3);
      expect(resolveTask).toHaveBeenCalledWith('identity-1', task.id);
      expect(links).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            subject: task,
            state: 'resolved',
            title: 'Write tests',
            reason: null,
          }),
          expect.objectContaining({
            subject: { type: 'goal', id: LINKED_GOAL_ID },
            state: 'resolved',
            title: 'Ship S4',
            reason: null,
          }),
          expect.objectContaining({
            subject: external,
            state: 'resolved',
            title: 'bodysense.body/report/report-1',
            reason: null,
          }),
        ]),
      );
      expect(new Set(links.map((link) => link.relationId)).size).toBe(3);

      // The Goal slice of the new read agrees with the pre-existing reverse port.
      const legacy = await goalLinks.listGoalsForKnowledge('identity-1', {
        knowledgeDocument: report,
      } as never);
      const goalLink = links.find((link) => link.subject.type === 'goal')!;
      expect(legacy).toHaveLength(1);
      expect(goalLink.relationId).toBe(legacy[0]!.relationId);
      expect(goalLink.knowledgeDocument).toEqual(legacy[0]!.knowledgeDocument);
      expect(goalLink.subject).toEqual({ type: 'goal', id: legacy[0]!.goalId });

      // The capability surface returns exactly what the internal port returned.
      const module = createGoalKnowledgeElectronModule({
        service: goalLinks,
        listKnowledgeSubjectLinks: (identityId, request) =>
          subjects.listForKnowledge(identityId, request),
      });
      module.register({
        db: {} as never,
        auth: { requireRequestContext: vi.fn().mockResolvedValue({ identityId: 'identity-1' }) },
      });
      const viaIpc = await handlers.get(RelationChannels.GOAL_KNOWLEDGE_SUBJECTS)?.(
        {},
        { knowledgeDocument: report },
      );
      expect(viaIpc).toEqual(ok(links));

      // A Goal that can no longer be read keeps its edge and original reference.
      goals.clear();
      resolveTask.mockResolvedValue(null);
      const afterDelete = await subjects.listForKnowledge('identity-1', {
        knowledgeDocument: report,
      });
      expect(afterDelete).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            subject: task,
            state: 'missing',
            title: null,
            reason: 'task-not-found',
          }),
          expect.objectContaining({
            relationId: links.find((link) => link.subject.type === 'goal')!.relationId,
            subject: { type: 'goal', id: LINKED_GOAL_ID },
            state: 'missing',
            title: null,
            reason: 'goal-not-found',
          }),
          expect.objectContaining({ subject: external, state: 'resolved' }),
        ]),
      );
      expect(
        await handlers.get(RelationChannels.GOAL_KNOWLEDGE_SUBJECTS)?.(
          {},
          { knowledgeDocument: report },
        ),
      ).toEqual(ok(afterDelete));

      // A note deleted from the Vault is not silently recreated; the read is empty.
      await fs.promises.rm(path.join(vault, 'notes/Weekly review.md'));
      expect(await subjects.listForKnowledge('identity-1', { knowledgeDocument: report })).toEqual(
        [],
      );
    } finally {
      await fs.promises.rm(root, { recursive: true, force: true });
    }
  });
});
