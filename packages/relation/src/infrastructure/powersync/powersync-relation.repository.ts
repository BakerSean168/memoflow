import type { IElectronDatabase, IElectronDatabaseTransaction } from '@memoflow/desktop-contracts';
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

interface RelationRow {
  id: string;
  identity_id: string;
  subject_type: string;
  subject_id: string;
  relation_type: string;
  object_type: string;
  object_id: string;
  created_at: string;
  updated_at: string;
}

export class PowerSyncRelationRepository implements RelationRepository {
  constructor(
    private readonly db: IElectronDatabase,
    private readonly idFactory: () => string = () => globalThis.crypto.randomUUID(),
    private readonly now: () => number = () => Date.now(),
  ) {}

  add(input: AddRelationInput): Promise<RelationDTO> {
    return this.db.writeTransaction(async (tx) => {
      const existing = await findExact(tx, input);
      if (existing) return fromRow(existing);
      const id = this.idFactory();
      const timestamp = new Date(this.now()).toISOString();
      await tx.execute(
        `INSERT INTO relations
         (id, identity_id, subject_type, subject_id, relation_type, object_type, object_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          input.identityId,
          input.subject.type,
          subjectStorageId(input.subject),
          input.relationType,
          input.object.type,
          subjectStorageId(input.object),
          timestamp,
          timestamp,
        ],
      );
      return RelationDTOSchema.parse({
        id,
        subject: input.subject,
        relationType: input.relationType,
        object: input.object,
        createdAt: this.now(),
      });
    });
  }

  async deleteById(identityId: string, relationId: string): Promise<boolean> {
    return this.db.writeTransaction(async (tx) => {
      const existing = await tx.getOptional(
        'SELECT 1 FROM relations WHERE id = ? AND identity_id = ?',
        [relationId, identityId],
      );
      if (!existing) return false;
      await tx.execute('DELETE FROM relations WHERE id = ? AND identity_id = ?', [
        relationId,
        identityId,
      ]);
      return true;
    });
  }

  async deleteExact(input: AddRelationInput): Promise<boolean> {
    return this.db.writeTransaction(async (tx) => {
      const existing = await tx.getOptional(
        `SELECT 1 FROM relations
       WHERE identity_id = ? AND subject_type = ? AND subject_id = ?
         AND relation_type = ? AND object_type = ? AND object_id = ?`,
        relationParams(input),
      );
      if (!existing) return false;
      await tx.execute(
        `DELETE FROM relations
       WHERE identity_id = ? AND subject_type = ? AND subject_id = ?
         AND relation_type = ? AND object_type = ? AND object_id = ?`,
        relationParams(input),
      );
      return true;
    });
  }

  async deleteAllForEntity(identityId: string, entity: SubjectRef): Promise<number> {
    return this.db.writeTransaction(async (tx) => {
      const { count } = await tx.get<{ count: number }>(
        `SELECT COUNT(*) as count FROM relations
       WHERE identity_id = ?
         AND ((subject_type = ? AND subject_id = ?) OR (object_type = ? AND object_id = ?))`,
        [identityId, entity.type, subjectStorageId(entity), entity.type, subjectStorageId(entity)],
      );
      await tx.execute(
        `DELETE FROM relations
       WHERE identity_id = ?
         AND ((subject_type = ? AND subject_id = ?) OR (object_type = ? AND object_id = ?))`,
        [identityId, entity.type, subjectStorageId(entity), entity.type, subjectStorageId(entity)],
      );
      return Number(count);
    });
  }

  async findBySubject(identityId: string, subject: SubjectRef): Promise<RelationDTO[]> {
    const rows = await this.db.getAll<RelationRow>(
      `SELECT * FROM relations
       WHERE identity_id = ? AND subject_type = ? AND subject_id = ?
       ORDER BY created_at ASC, id ASC`,
      [identityId, subject.type, subjectStorageId(subject)],
    );
    return rows.map(fromRow);
  }

  async findPageBySubject(query: RelationSubjectPageQuery): Promise<RelationPage> {
    const clauses = ['identity_id = ?', 'subject_type = ?', 'subject_id = ?'];
    const params: unknown[] = [
      query.identityId,
      query.subject.type,
      subjectStorageId(query.subject),
    ];
    if (query.relationType) {
      clauses.push('relation_type = ?');
      params.push(query.relationType);
    }
    if (query.objectType) {
      clauses.push('object_type = ?');
      params.push(query.objectType);
    }
    const where = clauses.join(' AND ');
    const [rows, counts] = await Promise.all([
      this.db.getAll<RelationRow>(
        `SELECT * FROM relations
         WHERE ${where}
         ORDER BY created_at ASC, id ASC
         LIMIT ? OFFSET ?`,
        [...params, query.limit, query.offset],
      ),
      this.db.getAll<{ count: number }>(
        `SELECT COUNT(*) as count FROM relations WHERE ${where}`,
        params,
      ),
    ]);
    return {
      items: rows.map(fromRow),
      total: Number(counts[0]?.count ?? 0),
      limit: query.limit,
      offset: query.offset,
    };
  }

  async findByObject(identityId: string, object: SubjectRef): Promise<RelationDTO[]> {
    const rows = await this.db.getAll<RelationRow>(
      `SELECT * FROM relations
       WHERE identity_id = ? AND object_type = ? AND object_id = ?
       ORDER BY created_at ASC, id ASC`,
      [identityId, object.type, subjectStorageId(object)],
    );
    return rows.map(fromRow);
  }
}

function relationParams(input: AddRelationInput): unknown[] {
  return [
    input.identityId,
    input.subject.type,
    subjectStorageId(input.subject),
    input.relationType,
    input.object.type,
    subjectStorageId(input.object),
  ];
}

function findExact(
  tx: IElectronDatabaseTransaction,
  input: AddRelationInput,
): Promise<RelationRow | null> {
  return tx.getOptional<RelationRow>(
    `SELECT * FROM relations
     WHERE identity_id = ? AND subject_type = ? AND subject_id = ?
       AND relation_type = ? AND object_type = ? AND object_id = ? LIMIT 1`,
    relationParams(input),
  );
}

function fromRow(row: RelationRow): RelationDTO {
  const createdAt = new Date(row.created_at).getTime();
  if (!Number.isFinite(createdAt))
    throw new TypeError('Persisted Relation created_at must be valid.');
  return RelationDTOSchema.parse({
    id: row.id,
    subject: subjectFromStorage(row.subject_type, row.subject_id),
    relationType: row.relation_type,
    object: subjectFromStorage(row.object_type, row.object_id),
    createdAt,
  });
}
