import { describe, expect, it } from 'vitest';
import {
  GoalKnowledgeEdgeListReqSchema,
  GoalKnowledgeEdgePageSchema,
  GoalKnowledgeLinkReqSchema,
  KnowledgeSubjectLinkSchema,
  RelationDTOSchema,
  SubjectRefSchema,
} from './index';

const GOAL_ID = 'IGoalId_550e8400-e29b-41d4-a716-446655440000';
const DOCUMENT_ID = 'kdoc_550e8400-e29b-41d4-a716-446655440090';
const SPACE_ID = 'KnowledgeSpaceId_550e8400-e29b-41d4-a716-446655440091';

describe('Shared Relation contracts', () => {
  it('accepts ADR-090 stable KnowledgeDocumentId for note refs and rejects path/projection ids', () => {
    expect(SubjectRefSchema.parse({ type: 'note', id: DOCUMENT_ID })).toEqual({
      type: 'note',
      id: DOCUMENT_ID,
    });
    expect(SubjectRefSchema.safeParse({ type: 'note', id: 'notes/interview.md' }).success).toBe(
      false,
    );
    expect(
      SubjectRefSchema.safeParse({ type: 'note', id: 'projection-notes-interview-md' }).success,
    ).toBe(false);
  });

  it('accepts an owned Schedule as an explicit relation subject', () => {
    const SCHEDULE_ID = 'IScheduleId_550e8400-e29b-41d4-a716-446655440123';
    const TASK_ID = 'ITaskPlanId_00000000-0000-4000-8000-000000000042';
    expect(SubjectRefSchema.parse({ type: 'schedule', id: SCHEDULE_ID })).toEqual({
      type: 'schedule',
      id: SCHEDULE_ID,
    });
    expect(
      RelationDTOSchema.safeParse({
        id: 'relation-1',
        subject: { type: 'schedule', id: SCHEDULE_ID },
        relationType: 'related',
        object: { type: 'task', id: TASK_ID },
        createdAt: 1,
      }).success,
    ).toBe(true);
    expect(SubjectRefSchema.safeParse({ type: 'schedule', id: '' }).success).toBe(false);
    // Routine is still not a relation subject type.
    expect(SubjectRefSchema.safeParse({ type: 'routine', id: SCHEDULE_ID }).success).toBe(false);
  });

  it('keeps generic relation serialized semantics strict and finite', () => {
    expect(
      RelationDTOSchema.safeParse({
        id: 'relation-1',
        subject: { type: 'goal', id: GOAL_ID },
        relationType: 'related',
        object: { type: 'note', id: DOCUMENT_ID },
        createdAt: 1,
      }).success,
    ).toBe(true);
    expect(
      RelationDTOSchema.safeParse({
        id: 'relation-1',
        subject: { type: 'goal', id: GOAL_ID },
        relationType: 'related',
        object: { type: 'note', id: DOCUMENT_ID },
        createdAt: Number.NaN,
      }).success,
    ).toBe(false);
  });

  it('uses the full KnowledgeDocumentRef at the typed GoalKnowledge boundary', () => {
    expect(
      GoalKnowledgeLinkReqSchema.parse({
        goalId: GOAL_ID,
        knowledgeDocument: { knowledgeSpaceId: SPACE_ID, documentId: DOCUMENT_ID },
      }),
    ).toEqual({
      goalId: GOAL_ID,
      knowledgeDocument: { knowledgeSpaceId: SPACE_ID, documentId: DOCUMENT_ID },
    });
  });

  it('keeps Goal Knowledge edge pagination stable-id only', () => {
    const req = GoalKnowledgeEdgeListReqSchema.parse({ goalId: GOAL_ID, limit: 5, offset: 10 });
    expect(req).toEqual({ goalId: GOAL_ID, limit: 5, offset: 10 });
    expect(
      GoalKnowledgeEdgePageSchema.parse({
        items: [
          { relationId: 'relation-1', goalId: GOAL_ID, documentId: DOCUMENT_ID, createdAt: 1 },
        ],
        total: 21,
        limit: 5,
        offset: 10,
      }),
    ).toMatchObject({ total: 21, limit: 5, offset: 10 });
    expect(
      GoalKnowledgeEdgePageSchema.safeParse({
        items: [
          { relationId: 'relation-1', goalId: GOAL_ID, documentId: 'notes/path.md', createdAt: 1 },
        ],
        total: 1,
        limit: 5,
        offset: 0,
      }).success,
    ).toBe(false);
  });

  it('keeps a missing Goal link as a tombstone and labels external subjects', () => {
    const base = {
      relationId: 'relation-1',
      knowledgeDocument: { knowledgeSpaceId: SPACE_ID, documentId: DOCUMENT_ID },
      createdAt: 1,
    };
    expect(
      KnowledgeSubjectLinkSchema.parse({
        ...base,
        subject: { type: 'goal', id: GOAL_ID },
        state: 'missing',
        title: null,
        reason: 'goal-not-found',
      }),
    ).toMatchObject({ state: 'missing', title: null, reason: 'goal-not-found' });
    expect(
      KnowledgeSubjectLinkSchema.parse({
        ...base,
        subject: {
          type: 'external',
          pluginId: 'bodysense.body',
          datasetId: 'bodysense.body',
          objectType: 'report',
          objectId: 'report-1',
        },
        state: 'resolved',
        title: 'bodysense.body/report/report-1',
        reason: null,
      }),
    ).toMatchObject({ state: 'resolved' });
    const missingTask = {
      ...base,
      subject: { type: 'task', id: 'ITaskPlanId_00000000-0000-4000-8000-000000000042' },
      state: 'missing',
      title: null,
      reason: 'task-not-found',
    };
    expect(KnowledgeSubjectLinkSchema.parse(missingTask)).toMatchObject(missingTask);
    expect(
      KnowledgeSubjectLinkSchema.safeParse({ ...missingTask, reason: 'goal-not-found' }).success,
    ).toBe(false);
    // A resolved link must carry a title and a tombstone must carry a reason.
    expect(
      KnowledgeSubjectLinkSchema.safeParse({
        ...base,
        subject: { type: 'goal', id: GOAL_ID },
        state: 'resolved',
        title: null,
        reason: null,
      }).success,
    ).toBe(false);
    expect(
      KnowledgeSubjectLinkSchema.safeParse({
        ...base,
        subject: { type: 'goal', id: GOAL_ID },
        state: 'missing',
        title: null,
        reason: null,
      }).success,
    ).toBe(false);
  });
});
