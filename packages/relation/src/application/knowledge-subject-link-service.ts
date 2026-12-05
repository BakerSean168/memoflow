import {
  GoalsForKnowledgeReqSchema,
  KnowledgeSubjectLinkListSchema,
  type ExternalSubjectRef,
  type GoalsForKnowledgeReq,
  type KnowledgeSubjectLink,
} from '@memoflow/relation-contracts';
import type { GoalId } from '@memoflow/goal-contracts';
import type { RelationRepository } from '../domain/relation-repository';
import type { KnowledgeDocumentRefResolver } from './goal-knowledge-service';

/** Goal owner join: a null label means the Goal is deleted or not visible here. */
export interface KnowledgeGoalLabelPort {
  resolve(identityId: string, goalId: GoalId): Promise<{ title: string } | null>;
}

/** Human-readable reference for an external plugin object; identity is the label. */
export function externalSubjectLabel(subject: ExternalSubjectRef): string {
  return `${subject.pluginId}/${subject.objectType}/${subject.objectId}`;
}

/**
 * Reverse read from a Knowledge note to every linked business subject.
 *
 * Relation owns the edge and the Knowledge identity; Goal titles come through
 * the owner port so a deleted Goal turns into a tombstone instead of vanishing.
 */
export class KnowledgeSubjectLinkService {
  constructor(
    private readonly relations: RelationRepository,
    private readonly knowledge: KnowledgeDocumentRefResolver,
    private readonly goals: KnowledgeGoalLabelPort,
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
      if (row.subject.type === 'goal') {
        const goal = await this.goals.resolve(identityId, row.subject.id);
        links.push({
          relationId: row.id,
          knowledgeDocument: resolved,
          subject: row.subject,
          state: goal ? 'resolved' : 'missing',
          title: goal?.title ?? null,
          reason: goal ? null : 'goal-not-found',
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
