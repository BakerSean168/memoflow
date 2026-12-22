import { z } from 'zod';
import type { KnowledgeDocumentId } from '@memoflow/repository-contracts';
import type { TaskPlanId } from '@memoflow/task-contracts';
import type { GoalId } from '@memoflow/goal-contracts';
import { brandedId } from '@memoflow/shared-primitives/zod-extensions';
import type { Result } from '@memoflow/transport-contracts/result';
import {
  KnowledgeDocumentIdSchema,
  KnowledgeDocumentIdWireSchema,
  KnowledgeDocumentRefSchema,
  KnowledgeNoteBindingCandidateSchema,
  type KnowledgeDocumentRef,
} from '@memoflow/repository-contracts';
import { ScheduleSubjectRefSchema } from './schedule-subject';
export { ScheduleSubjectRefSchema } from './schedule-subject';

export const SubjectTypes = [
  'note',
  'goal',
  'task',
  'habit',
  'wallet',
  'external',
  'schedule',
] as const;
export type SubjectType = (typeof SubjectTypes)[number];

export const RelationTypes = ['references', 'related', 'depends_on', 'contributes_to'] as const;
export const RelationTypeSchema = z.enum(RelationTypes);
export type RelationType = z.infer<typeof RelationTypeSchema>;

const GenericUuidOrPrefixedIdSchema = z.string().min(1);

export const ExternalSubjectRefSchema = z
  .object({
    type: z.literal('external'),
    pluginId: z.string().regex(/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/),
    datasetId: z.string().min(1),
    objectType: z.string().min(1),
    objectId: z.string().min(1),
  })
  .strict();

export type ExternalSubjectRef = z.infer<typeof ExternalSubjectRefSchema>;

export const SubjectRefSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('note'),
      id: KnowledgeDocumentIdWireSchema as unknown as z.ZodType<KnowledgeDocumentId>,
    })
    .strict(),
  z.object({ type: z.literal('goal'), id: brandedId<GoalId>() }).strict(),
  z.object({ type: z.literal('task'), id: brandedId<TaskPlanId>() }).strict(),
  z.object({ type: z.literal('habit'), id: GenericUuidOrPrefixedIdSchema }).strict(),
  z.object({ type: z.literal('wallet'), id: GenericUuidOrPrefixedIdSchema }).strict(),
  ScheduleSubjectRefSchema,
  ExternalSubjectRefSchema,
]);
export type SubjectRef = z.infer<typeof SubjectRefSchema>;

export type NoteSubjectRef = Extract<SubjectRef, { type: 'note' }> & {
  readonly id: KnowledgeDocumentId;
};

export const RelationDTOSchema = z
  .object({
    id: z.string().min(1),
    subject: SubjectRefSchema,
    relationType: RelationTypeSchema,
    object: SubjectRefSchema,
    createdAt: z.number().finite(),
  })
  .strict();
export type RelationDTO = z.infer<typeof RelationDTOSchema>;

export const CreateRelationReqSchema = z
  .object({
    subject: SubjectRefSchema,
    relationType: RelationTypeSchema,
    object: SubjectRefSchema,
  })
  .strict();
export type CreateRelationReq = z.infer<typeof CreateRelationReqSchema>;

export const DeleteRelationReqSchema = z.object({ relationId: z.string().min(1) }).strict();
export type DeleteRelationReq = z.infer<typeof DeleteRelationReqSchema>;

export const GoalKnowledgeLinkReqSchema = z
  .object({
    goalId: brandedId<GoalId>(),
    knowledgeDocument: KnowledgeDocumentRefSchema,
  })
  .strict();
export type GoalKnowledgeLinkReq = z.infer<typeof GoalKnowledgeLinkReqSchema>;

export const GoalKnowledgeListReqSchema = z.object({ goalId: brandedId<GoalId>() }).strict();
export type GoalKnowledgeListReq = z.infer<typeof GoalKnowledgeListReqSchema>;

export const GoalsForKnowledgeReqSchema = z
  .object({ knowledgeDocument: KnowledgeDocumentRefSchema })
  .strict();
export type GoalsForKnowledgeReq = z.infer<typeof GoalsForKnowledgeReqSchema>;

export const GoalKnowledgeRelationSchema = z
  .object({
    relationId: z.string().min(1),
    goalId: brandedId<GoalId>(),
    knowledgeDocument: KnowledgeDocumentRefSchema,
    createdAt: z.number().finite(),
  })
  .strict();
export type GoalKnowledgeRelation = z.infer<typeof GoalKnowledgeRelationSchema>;

/** Supported reverse subjects for a Knowledge note. */
export const KnowledgeSubjectLinkSubjectSchema = z.union([
  z.object({ type: z.literal('goal'), id: brandedId<GoalId>() }).strict(),
  z.object({ type: z.literal('task'), id: brandedId<TaskPlanId>() }).strict(),
  ExternalSubjectRefSchema,
]);
export type KnowledgeSubjectLinkSubject = z.infer<typeof KnowledgeSubjectLinkSubjectSchema>;

/**
 * Reverse link read from one Knowledge note. A Goal or Task that no longer resolves
 * stays in the list as a tombstone carrying its original reference and reason;
 * it is never dropped silently.
 */
export const KnowledgeSubjectLinkSchema = z
  .object({
    relationId: z.string().min(1),
    knowledgeDocument: KnowledgeDocumentRefSchema,
    subject: KnowledgeSubjectLinkSubjectSchema,
    state: z.enum(['resolved', 'missing']),
    title: z.string().min(1).nullable(),
    reason: z.enum(['goal-not-found', 'task-not-found']).nullable(),
    createdAt: z.number().finite(),
  })
  .strict()
  .superRefine((link, context) => {
    const expectedReason = link.state === 'missing' ? `${link.subject.type}-not-found` : null;
    if (link.reason !== expectedReason) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['reason'],
        message: 'A missing Goal or Task must carry the matching reason',
      });
    }
    if ((link.state === 'resolved') !== (link.title !== null)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['title'],
        message: 'Resolved links carry a title; tombstones keep the original reference',
      });
    }
  });
export type KnowledgeSubjectLink = z.infer<typeof KnowledgeSubjectLinkSchema>;

export const KnowledgeSubjectLinkListSchema = z.array(KnowledgeSubjectLinkSchema);

export type GoalKnowledgeDocumentRef = KnowledgeDocumentRef;

/**
 * One command binds a discovered Vault note to a Goal: the candidate carries the
 * bytes the UI observed, and Main owns the identity marker write. The candidate
 * shape lives in repository contracts, which owns path identity.
 */
export {
  KnowledgeNoteBindingCandidateSchema as GoalKnowledgeNoteCandidateSchema,
  type KnowledgeNoteBindingCandidate as GoalKnowledgeNoteCandidate,
} from '@memoflow/repository-contracts';

export const BindGoalKnowledgeNoteReqSchema = z
  .object({
    goalId: brandedId<GoalId>(),
    candidate: KnowledgeNoteBindingCandidateSchema,
    requestId: z.string().trim().min(1).max(200),
  })
  .strict();
export type BindGoalKnowledgeNoteReq = z.infer<typeof BindGoalKnowledgeNoteReqSchema>;

export const BindGoalKnowledgeNoteResSchema = z
  .object({
    status: z.enum(['linked', 'partial']),
    documentId: KnowledgeDocumentIdSchema,
    relationId: z.string().min(1).nullable(),
    markerCreated: z.boolean(),
    knowledgeDocument: KnowledgeDocumentRefSchema,
    /** True when the marker exists but the relation edge still needs a retry. */
    retryable: z.boolean(),
  })
  .strict();
export type BindGoalKnowledgeNoteRes = z.infer<typeof BindGoalKnowledgeNoteResSchema>;

/**
 * Goal↔Knowledge relation port shared by every surface.
 * 跨表面共享的 Goal↔Knowledge 关系端口。
 *
 * The contract owns the port shape only; HTTP, IPC and in-process adapters live
 * with their transports. Consumers that need a subset narrow it with `Pick<>`
 * instead of redeclaring the members.
 * 契约只负责端口形状，HTTP/IPC/进程内适配器归属各自传输层；只需子集的消费方用
 * `Pick<>` 收窄，不重复声明成员。
 */
export interface GoalKnowledgeClientPort {
  linkGoalKnowledge(request: GoalKnowledgeLinkReq): Promise<Result<GoalKnowledgeRelation>>;
  unlinkGoalKnowledge(request: GoalKnowledgeLinkReq): Promise<Result<{ unlinked: boolean }>>;
  listGoalKnowledge(request: GoalKnowledgeListReq): Promise<Result<GoalKnowledgeRelation[]>>;
  listGoalsForKnowledge(request: GoalsForKnowledgeReq): Promise<Result<GoalKnowledgeRelation[]>>;
  /** Create (or reuse) the note identity, then write the relation edge once. */
  bindGoalKnowledgeNote(
    request: BindGoalKnowledgeNoteReq,
  ): Promise<Result<BindGoalKnowledgeNoteRes>>;
  /**
   * Every link from one note to a business subject (Goal or external plugin
   * object). Desktop joins the Goal owner to label a link or keep a tombstone;
   * Web has no Local Vault note identity and answers with a typed failure.
   */
  listKnowledgeSubjectLinks(request: GoalsForKnowledgeReq): Promise<Result<KnowledgeSubjectLink[]>>;
}

export const GoalKnowledgeEdgePageRequestSchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).default(20),
    offset: z.coerce.number().int().min(0).default(0),
  })
  .strict();
export type GoalKnowledgeEdgePageRequest = z.input<typeof GoalKnowledgeEdgePageRequestSchema>;

export const GoalKnowledgeEdgeListReqSchema = GoalKnowledgeEdgePageRequestSchema.extend({
  goalId: brandedId<GoalId>(),
});
export type GoalKnowledgeEdgeListReq = z.input<typeof GoalKnowledgeEdgeListReqSchema>;

export const GoalKnowledgeEdgeRefSchema = z
  .object({
    relationId: z.string().min(1),
    goalId: brandedId<GoalId>(),
    documentId: KnowledgeDocumentIdSchema,
    createdAt: z.number().finite(),
  })
  .strict();
export type GoalKnowledgeEdgeRef = z.infer<typeof GoalKnowledgeEdgeRefSchema>;

export const GoalKnowledgeEdgePageSchema = z
  .object({
    items: z.array(GoalKnowledgeEdgeRefSchema),
    total: z.number().int().min(0),
    limit: z.number().int().min(1).max(100),
    offset: z.number().int().min(0),
  })
  .strict();
export type GoalKnowledgeEdgePage = z.infer<typeof GoalKnowledgeEdgePageSchema>;

export const TaskKnowledgeEdgeListReqSchema = GoalKnowledgeEdgePageRequestSchema.extend({
  taskPlanId: brandedId<TaskPlanId>(),
});
export type TaskKnowledgeEdgeListReq = z.input<typeof TaskKnowledgeEdgeListReqSchema>;

export const TaskKnowledgeEdgeRefSchema = z
  .object({
    relationId: z.string().min(1),
    taskPlanId: brandedId<TaskPlanId>(),
    documentId: KnowledgeDocumentIdSchema,
    createdAt: z.number().finite(),
  })
  .strict();
export type TaskKnowledgeEdgeRef = z.infer<typeof TaskKnowledgeEdgeRefSchema>;

export const TaskKnowledgeEdgePageSchema = z
  .object({
    items: z.array(TaskKnowledgeEdgeRefSchema),
    total: z.number().int().min(0),
    limit: z.number().int().min(1).max(100),
    offset: z.number().int().min(0),
  })
  .strict();
export type TaskKnowledgeEdgePage = z.infer<typeof TaskKnowledgeEdgePageSchema>;

/** Encode external identity as a tuple in the existing type/id persistence columns. */
export function subjectStorageId(ref: SubjectRef): string {
  return ref.type === 'external'
    ? JSON.stringify([ref.pluginId, ref.datasetId, ref.objectType, ref.objectId])
    : ref.id;
}

/** Restore the transport shape; malformed persisted external references fail closed. */
export function subjectFromStorage(type: string, id: string): SubjectRef {
  if (type !== 'external') return SubjectRefSchema.parse({ type, id });
  const tuple: unknown = JSON.parse(id);
  const [pluginId, datasetId, objectType, objectId] = z
    .tuple([z.string(), z.string(), z.string(), z.string()])
    .parse(tuple);
  return ExternalSubjectRefSchema.parse({ type, pluginId, datasetId, objectType, objectId });
}
