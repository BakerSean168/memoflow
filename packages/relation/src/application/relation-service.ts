import {
  CreateRelationReqSchema,
  DeleteRelationReqSchema,
  SubjectRefSchema,
  type CreateRelationReq,
  type RelationDTO,
  type SubjectRef,
} from '@memoflow/relation-contracts';
import type { RelationRepository } from '../domain/relation-repository';

export class RelationService {
  constructor(private readonly repository: RelationRepository) {}

  add(identityId: string, request: CreateRelationReq): Promise<RelationDTO> {
    assertNoteIdentity(request);
    const input = CreateRelationReqSchema.parse(request);
    return this.repository.add({ identityId, ...input });
  }

  async remove(identityId: string, relationId: string): Promise<boolean> {
    const request = DeleteRelationReqSchema.parse({ relationId });
    return this.repository.deleteById(identityId, request.relationId);
  }

  async removeExact(identityId: string, request: CreateRelationReq): Promise<boolean> {
    assertNoteIdentity(request);
    const input = CreateRelationReqSchema.parse(request);
    return this.repository.deleteExact({ identityId, ...input });
  }

  async removeAllForEntity(identityId: string, entity: SubjectRef): Promise<number> {
    return this.repository.deleteAllForEntity(identityId, SubjectRefSchema.parse(entity));
  }

  async forward(identityId: string, subject: SubjectRef): Promise<RelationDTO[]> {
    return this.repository.findBySubject(identityId, SubjectRefSchema.parse(subject));
  }

  async reverse(identityId: string, object: SubjectRef): Promise<RelationDTO[]> {
    return this.repository.findByObject(identityId, SubjectRefSchema.parse(object));
  }
}

function assertNoteIdentity(request: CreateRelationReq): void {
  for (const node of [request.subject, request.object]) {
    if (node?.type === 'note' && !node.id) {
      throw Object.assign(new Error('Adopt the note identity before creating a relation.'), {
        code: 'KNOWLEDGE_DOCUMENT_ID_REQUIRED',
      });
    }
  }
}
