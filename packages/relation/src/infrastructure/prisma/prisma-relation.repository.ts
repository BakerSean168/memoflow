import type { PrismaClient } from '@memoflow/database';
import {
  subjectStorageId,
  subjectFromStorage,
  RelationDTOSchema,
  type RelationDTO,
  type SubjectRef,
} from '@memoflow/relation-contracts';
import type {
  AddRelationInput,
  RelationPage,
  RelationRepository,
  RelationSubjectPageQuery,
} from '../../domain/relation-repository';

type Db = Pick<PrismaClient, 'relation'>;
type RelationRow = Awaited<ReturnType<Db['relation']['findFirst']>>;

export class PrismaRelationRepository implements RelationRepository {
  constructor(
    private readonly db: Db,
    private readonly idFactory: () => string = () => globalThis.crypto.randomUUID(),
  ) {}

  async add(input: AddRelationInput): Promise<RelationDTO> {
    const existing = await this.findExact(input);
    if (existing) return existing;
    try {
      const row = await this.db.relation.create({
        data: {
          id: this.idFactory(),
          identityId: input.identityId,
          subjectType: input.subject.type,
          subjectId: subjectStorageId(input.subject),
          relationType: input.relationType,
          objectType: input.object.type,
          objectId: subjectStorageId(input.object),
        },
      });
      return toDTO(row);
    } catch (cause) {
      const raced = await this.findExact(input);
      if (raced) return raced;
      throw cause;
    }
  }

  async deleteById(identityId: string, relationId: string): Promise<boolean> {
    const result = await this.db.relation.deleteMany({ where: { id: relationId, identityId } });
    return result.count > 0;
  }

  async deleteExact(input: AddRelationInput): Promise<boolean> {
    const result = await this.db.relation.deleteMany({ where: relationWhere(input) });
    return result.count > 0;
  }

  async deleteAllForEntity(identityId: string, entity: SubjectRef): Promise<number> {
    const result = await this.db.relation.deleteMany({
      where: {
        identityId,
        OR: [
          { subjectType: entity.type, subjectId: subjectStorageId(entity) },
          { objectType: entity.type, objectId: subjectStorageId(entity) },
        ],
      },
    });
    return result.count;
  }

  async findBySubject(identityId: string, subject: SubjectRef): Promise<RelationDTO[]> {
    const rows = await this.db.relation.findMany({
      where: { identityId, subjectType: subject.type, subjectId: subjectStorageId(subject) },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    return rows.map(toDTO);
  }

  async findPageBySubject(query: RelationSubjectPageQuery): Promise<RelationPage> {
    const where = {
      identityId: query.identityId,
      subjectType: query.subject.type,
      subjectId: subjectStorageId(query.subject),
      ...(query.relationType ? { relationType: query.relationType } : {}),
      ...(query.objectType ? { objectType: query.objectType } : {}),
    };
    const [rows, total] = await Promise.all([
      this.db.relation.findMany({
        where,
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: query.limit,
        skip: query.offset,
      }),
      this.db.relation.count({ where }),
    ]);
    return {
      items: rows.map(toDTO),
      total,
      limit: query.limit,
      offset: query.offset,
    };
  }

  async findByObject(identityId: string, object: SubjectRef): Promise<RelationDTO[]> {
    const rows = await this.db.relation.findMany({
      where: { identityId, objectType: object.type, objectId: subjectStorageId(object) },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    return rows.map(toDTO);
  }

  private async findExact(input: AddRelationInput): Promise<RelationDTO | null> {
    const row = await this.db.relation.findFirst({ where: relationWhere(input) });
    return row ? toDTO(row) : null;
  }
}

function relationWhere(input: AddRelationInput) {
  return {
    identityId: input.identityId,
    subjectType: input.subject.type,
    subjectId: subjectStorageId(input.subject),
    relationType: input.relationType,
    objectType: input.object.type,
    objectId: subjectStorageId(input.object),
  } as const;
}

function toDTO(row: NonNullable<RelationRow>): RelationDTO {
  return RelationDTOSchema.parse({
    id: row.id,
    subject: subjectFromStorage(row.subjectType, row.subjectId),
    relationType: row.relationType,
    object: subjectFromStorage(row.objectType, row.objectId),
    createdAt: row.createdAt.getTime(),
  });
}
