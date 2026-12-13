import {
  GoalsForKnowledgeReqSchema,
  KnowledgeSubjectLinkListSchema,
  type ExternalSubjectRef,
  type GoalsForKnowledgeReq,
  type KnowledgeSubjectLink,
  type TaskKnowledgeEdgeRef,
} from '@memoflow/relation-contracts';
import type { GoalId } from '@memoflow/goal-contracts';
import type { RelationRepository } from '../domain/relation-repository';
import type { KnowledgeDocumentRefResolver } from './goal-knowledge-service';

/** Goal owner join: a null label means the Goal is deleted or not visible here. */
export interface KnowledgeGoalLabelPort {
  resolve(identityId: string, goalId: GoalId): Promise<{ title: string } | null>;
}

export interface KnowledgeTaskLabelPort {
  resolve(
    identityId: string,
    taskPlanId: TaskKnowledgeEdgeRef['taskPlanId'],
  ): Promise<{ title: string } | null>;
}

/** Human-readable reference for an external plugin object; identity is the label. */
export function externalSubjectLabel(subject: ExternalSubjectRef): string {
  return `${subject.pluginId}/${subject.objectType}/${subject.objectId}`;
}

/**
 * Reverse read from a Knowledge note to every linked business subject.
 *
 * Relation owns the edge and the Knowledge identity; titles come through
 * the respective owner ports so missing plans stay visible as tombstones.
 */
export class KnowledgeSubjectLinkService {
  constructor(
    private readonly relations: RelationRepository,
    private readonly knowledge: KnowledgeDocumentRefResolver,
    private readonly goals: KnowledgeGoalLabelPort,
    private readonly tasks: KnowledgeTaskLabelPort,
  ) {}

  async listForKnowledge(
    identityId: string,
    request: GoalsForKnowledgeReq,
  ): Promise<KnowledgeSubjectLink[]> {
    const parsed = GoalsForKnowledgeReqSchema.parse(request);
    const resolved = await this.knowledge.resolve(identityId, parsed.knowledgeDocument.documentId);
    if (!resolved || resolved.knowledgeSpaceId !== parsed.knowledgeDocument.knowledgeSpaceId)
      return [];
    const rows = await this.relations.findByObject(identityId, {
      type: 'note',
      id: parsed.knowledgeDocument.documentId,
    });
    const links: KnowledgeSubjectLink[] = [];
    for (const row of rows) {
      if (row.relationType !== 'related') continue;
      if (row.subject.type === 'goal' || row.subject.type === 'task') {
        const label =
          row.subject.type === 'goal'
            ? await this.goals.resolve(identityId, row.subject.id)
            : await this.tasks.resolve(identityId, row.subject.id);
        links.push({
          relationId: row.id,
          knowledgeDocument: resolved,
          subject: row.subject,
          state: label ? 'resolved' : 'missing',
          title: label?.title ?? null,
          reason: label ? null : row.subject.type === 'goal' ? 'goal-not-found' : 'task-not-found',
          createdAt: row.createdAt,
        });
      } else if (row.subject.type === 'external') {
        links.push({
          relationId: row.id,
          knowledgeDocument: resolved,
          subject: row.subject,
          state: 'resolved',
          title: externalSubjectLabel(row.subject),
          reason: null,
          createdAt: row.createdAt,
        });
      }
    }
    return KnowledgeSubjectLinkListSchema.parse(links);
  }
}
