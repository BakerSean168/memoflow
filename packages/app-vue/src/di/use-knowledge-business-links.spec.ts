import { defineComponent } from 'vue';
import { mount } from '@vue/test-utils';
import { describe, expect, it, vi } from 'vitest';
import { fail, ok } from '@memoflow/transport-contracts/result';
import type { KnowledgeDocumentRef } from '@memoflow/repository-contracts';
import { GOAL_KNOWLEDGE_SERVICE_KEY } from './keys';
import { useKnowledgeBusinessLinks } from './use-knowledge-business-links';

type LinkEdge = {
  relationId: string;
  knowledgeDocument: KnowledgeDocumentRef;
  subject:
    | { type: 'goal' | 'task'; id: string }
    | {
        type: 'external';
        pluginId: string;
        datasetId: string;
        objectType: string;
        objectId: string;
      };
  state: 'resolved' | 'missing';
  title: string | null;
  reason: 'goal-not-found' | 'task-not-found' | null;
  createdAt: number;
};

function goalEdge(overrides: Partial<LinkEdge> = {}): LinkEdge {
  return {
    relationId: 'rel-1',
    knowledgeDocument: document,
    subject: { type: 'goal', id: 'goal-1' },
    state: 'resolved',
    title: 'Knowledge workflow',
    reason: null,
    createdAt: 1,
    ...overrides,
  };
}

function externalEdge(): LinkEdge {
  return {
    relationId: 'rel-2',
    knowledgeDocument: document,
    subject: {
      type: 'external',
      pluginId: 'bodysense.body',
      datasetId: 'bodysense.body',
      objectType: 'assessment',
      objectId: 'assessment-1',
    },
    state: 'resolved',
    title: 'bodysense.body/assessment/assessment-1',
    reason: null,
    createdAt: 1,
  };
}

function fixture() {
  let read!: ReturnType<typeof useKnowledgeBusinessLinks>;
  const relations = {
    listKnowledgeSubjectLinks: vi.fn(async () => ok([goalEdge()])),
  };
  const wrapper = mount(
    defineComponent({
      setup() {
        read = useKnowledgeBusinessLinks();
        return () => null;
      },
    }),
    {
      global: {
        provide: {
          [GOAL_KNOWLEDGE_SERVICE_KEY as symbol]: relations,
        },
      },
    },
  );
  return {
    read: (documents: KnowledgeDocumentRef[]) => read(documents),
    relations,
    wrapper,
  };
}
const document = {
  knowledgeSpaceId: 'space-1',
  documentId: 'kdoc_550e8400-e29b-41d4-a716-446655440101',
} as KnowledgeDocumentRef;
const second = {
  ...document,
  documentId: 'kdoc_550e8400-e29b-41d4-a716-446655440102',
} as KnowledgeDocumentRef;
describe('Knowledge business labels', () => {
  it('maps Task titles and preserves an unavailable Task as a typed reference', async () => {
    const f = fixture();
    f.relations.listKnowledgeSubjectLinks.mockResolvedValueOnce(
      ok([
        goalEdge({ subject: { type: 'task', id: 'task-1' }, title: 'Review' }),
        goalEdge({
          subject: { type: 'task', id: 'task-2' },
          state: 'missing',
          title: null,
          reason: 'task-not-found',
        }),
      ]),
    );
    expect((await f.read([document])).links).toMatchObject([
      { subjectType: 'task', subjectId: 'task-1', title: 'Review' },
      { subjectType: 'task', subjectId: 'task-2', title: 'task-2', reason: 'task-not-found' },
    ]);
    f.wrapper.unmount();
  });
  it('uses stable document refs, deduplicates documents and reads one edge set per note', async () => {
    const f = fixture();
    const links = await f.read([document, second, document]);
    expect(f.relations.listKnowledgeSubjectLinks).toHaveBeenCalledTimes(2);
    expect(f.relations.listKnowledgeSubjectLinks).toHaveBeenCalledWith({
      knowledgeDocument: document,
    });
    expect(links.links.map((link) => link.documentId)).toEqual([
      document.documentId,
      second.documentId,
    ]);
    expect(links.links[0]).toMatchObject({
      subjectType: 'goal',
      subjectId: 'goal-1',
      title: 'Knowledge workflow',
      state: 'resolved',
      reason: null,
    });
    expect(links.failures).toEqual([]);
    f.wrapper.unmount();
  });
  it('keeps sibling links when one relation query fails', async () => {
    const f = fixture();
    f.relations.listKnowledgeSubjectLinks.mockImplementation(
      (request: { knowledgeDocument: KnowledgeDocumentRef }) =>
        request.knowledgeDocument.documentId === document.documentId
          ? fail({ code: 'INTERNAL_ERROR', message: 'Read failed' })
          : ok([goalEdge()]),
    );
    const links = await f.read([document, second]);
    expect(links.links.map((link) => link.documentId)).toEqual([second.documentId]);
    expect(links.failures).toEqual([
      { stage: 'relations', code: 'INTERNAL_ERROR', documentId: document.documentId },
    ]);
    f.wrapper.unmount();
  });
  it('records a structured failure and keeps confirmed links when a thrown query rejects', async () => {
    const f = fixture();
    f.relations.listKnowledgeSubjectLinks.mockImplementation(
      (request: { knowledgeDocument: KnowledgeDocumentRef }) => {
        if (request.knowledgeDocument.documentId === document.documentId)
          return Promise.reject(new Error('socket hang up'));
        return ok([goalEdge()]);
      },
    );
    const links = await f.read([document, second]);
    expect(links.links.map((link) => link.documentId)).toEqual([second.documentId]);
    expect(links.failures).toEqual([
      { stage: 'relations', code: 'Error', documentId: document.documentId },
    ]);
    f.wrapper.unmount();
  });
  it('keeps a missing Goal as a tombstone with its original reference', async () => {
    const f = fixture();
    f.relations.listKnowledgeSubjectLinks.mockResolvedValueOnce(
      ok([goalEdge({ state: 'missing', title: null, reason: 'goal-not-found' })]),
    );
    const links = await f.read([document]);
    expect(links.links).toEqual([
      {
        documentId: document.documentId,
        subjectType: 'goal',
        subjectId: 'goal-1',
        title: 'goal-1',
        state: 'missing',
        reason: 'goal-not-found',
      },
    ]);
    expect(links.failures).toEqual([]);
    f.wrapper.unmount();
  });
  it('labels an external plugin object without impersonating a Goal', async () => {
    const f = fixture();
    f.relations.listKnowledgeSubjectLinks.mockResolvedValueOnce(ok([externalEdge()]));
    const links = await f.read([document]);
    expect(links.links).toEqual([
      {
        documentId: document.documentId,
        subjectType: 'external',
        subjectId: 'bodysense.body/bodysense.body/assessment/assessment-1',
        title: 'bodysense.body/assessment/assessment-1',
        state: 'resolved',
        reason: null,
      },
    ]);
    f.wrapper.unmount();
  });
  it('reads no relations without the owners bound', async () => {
    let read!: ReturnType<typeof useKnowledgeBusinessLinks>;
    const wrapper = mount(
      defineComponent({
        setup() {
          read = useKnowledgeBusinessLinks();
          return () => null;
        },
      }),
    );
    expect(await read([document])).toEqual({ links: [], failures: [] });
    wrapper.unmount();
  });
});
