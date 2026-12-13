import type {
  GoalContributionRetraction,
  IGoalRecordRepository,
  GoalRecordQueryOptions,
} from '../../../domain';
import { GoalRecord } from '../../../domain';
import { encodeIsoInstant, sqliteIsoInstantMsExpr } from '@memoflow/time';
import type { GoalPowerSyncDatabase, PowerSyncLockContext } from './shared';
import { PowerSyncGoalRecordMapper } from './mappers/powersync-goal-record.mapper';
import type { GoalRecordSourceTypeValue } from '@memoflow/goal-contracts';

function toEpochMs(value: Date | number): number {
  return typeof value === 'number' ? value : value.getTime();
}

function buildTimeFilters(
  options?: GoalRecordQueryOptions,
  column = 'recorded_at',
): {
  clauses: string[];
  params: unknown[];
} {
  const clauses: string[] = [];
  const params: unknown[] = [];
  const recordedExpr = sqliteIsoInstantMsExpr(column);

  if (options?.startTime !== undefined) {
    clauses.push(`${recordedExpr} >= ?`);
    params.push(toEpochMs(options.startTime));
  }

  if (options?.endTime !== undefined) {
    clauses.push(`${recordedExpr} <= ?`);
    params.push(toEpochMs(options.endTime));
  }

  return { clauses, params };
}

export class GoalRecordPowerSyncRepository implements IGoalRecordRepository {
  constructor(private readonly db: GoalPowerSyncDatabase | PowerSyncLockContext) {}

  async findByKeyResultId(
    identityId: string,
    keyResultId: string,
    options?: GoalRecordQueryOptions,
  ): Promise<GoalRecord[]> {
    const { clauses, params } = buildTimeFilters(options);
    const orderDir = options?.orderBy === 'desc' ? 'DESC' : 'ASC';
    const limitClause = options?.limit ? ' LIMIT ?' : '';
    const recordedExpr = sqliteIsoInstantMsExpr('recorded_at');

    const rows = await this.db.getAll<Record<string, unknown>>(
      `SELECT *
       FROM goal_records
       WHERE identity_id = ?
         AND key_result_id = ?
         AND retracted_at IS NULL
         ${clauses.length > 0 ? `AND ${clauses.join(' AND ')}` : ''}
       ORDER BY ${recordedExpr} ${orderDir}, id ${orderDir}${limitClause}`,
      options?.limit
        ? [identityId, keyResultId, ...params, options.limit]
        : [identityId, keyResultId, ...params],
    );

    return rows.map((row) => PowerSyncGoalRecordMapper.toDomain(row));
  }

  async findByGoalId(
    identityId: string,
    goalId: string,
    options?: GoalRecordQueryOptions,
  ): Promise<GoalRecord[]> {
    const { clauses, params } = buildTimeFilters(options, 'gr.recorded_at');
    const orderDir = options?.orderBy === 'desc' ? 'DESC' : 'ASC';
    const limitClause = options?.limit ? ' LIMIT ?' : '';
    const recordedExpr = sqliteIsoInstantMsExpr('gr.recorded_at');

    const rows = await this.db.getAll<Record<string, unknown>>(
      `SELECT gr.*
       FROM goal_records gr
       INNER JOIN key_results kr ON kr.id = gr.key_result_id
       WHERE gr.identity_id = ?
         AND kr.goal_id = ?
         AND gr.retracted_at IS NULL
         ${clauses.length > 0 ? `AND ${clauses.join(' AND ')}` : ''}
       ORDER BY ${recordedExpr} ${orderDir}, gr.id ${orderDir}${limitClause}`,
      options?.limit
        ? [identityId, goalId, ...params, options.limit]
        : [identityId, goalId, ...params],
    );

    return rows.map((row) => PowerSyncGoalRecordMapper.toDomain(row));
  }

  async findByKeyResultIds(
    identityId: string,
    keyResultIds: string[],
    options?: GoalRecordQueryOptions,
  ): Promise<Map<string, GoalRecord[]>> {
    const result = new Map<string, GoalRecord[]>();
    for (const keyResultId of keyResultIds) {
      result.set(keyResultId, []);
    }

    if (keyResultIds.length === 0) {
      return result;
    }

    const placeholders = keyResultIds.map(() => '?').join(', ');
    const { clauses, params } = buildTimeFilters(options);
    const orderDir = options?.orderBy === 'desc' ? 'DESC' : 'ASC';
    const limitClause = options?.limit ? ' LIMIT ?' : '';
    const recordedExpr = sqliteIsoInstantMsExpr('recorded_at');

    const rows = await this.db.getAll<Record<string, unknown>>(
      `SELECT *
       FROM goal_records
       WHERE identity_id = ?
         AND key_result_id IN (${placeholders})
         AND retracted_at IS NULL
         ${clauses.length > 0 ? `AND ${clauses.join(' AND ')}` : ''}
       ORDER BY ${recordedExpr} ${orderDir}, id ${orderDir}${limitClause}`,
      options?.limit
        ? [identityId, ...keyResultIds, ...params, options.limit]
        : [identityId, ...keyResultIds, ...params],
    );

    for (const row of rows) {
      const record = PowerSyncGoalRecordMapper.toDomain(row);
      const list = result.get(String(row.key_result_id)) ?? [];
      list.push(record);
      result.set(String(row.key_result_id), list);
    }

    return result;
  }

  async countByKeyResultId(identityId: string, keyResultId: string): Promise<number> {
    const row = await this.db.getOptional<{ count: number }>(
      `SELECT COUNT(*) as count
       FROM goal_records
       WHERE identity_id = ?
         AND key_result_id = ?
         AND retracted_at IS NULL`,
      [identityId, keyResultId],
    );

    return Number(row?.count ?? 0);
  }

  async findBySource(
    identityId: string,
    sourceType: GoalRecordSourceTypeValue,
    sourceId: string,
  ): Promise<GoalRecord | null> {
    const row = await this.db.getOptional<Record<string, unknown>>(
      `SELECT * FROM goal_records
       WHERE identity_id = ? AND source_type = ? AND source_id = ?
       LIMIT 1`,
      [identityId, sourceType, sourceId],
    );
    return row ? PowerSyncGoalRecordMapper.toDomain(row) : null;
  }

  async save(record: GoalRecord): Promise<void> {
    const dto = record.toServerDTO();

    const existing = await this.db.getOptional<{ id: string }>(
      `SELECT id FROM goal_records WHERE id = ? LIMIT 1`,
      [dto.id],
    );

    if (existing) {
      await this.db.execute(
        `UPDATE goal_records
         SET key_result_id = ?,
             identity_id = ?,
             goal_id = ?,
             value = ?,
             note = ?,
             authorship = ?,
             source_type = ?,
             source_id = ?,
             source_version = ?,
             retracted_at = ?,
             recorded_at = ?,
             updated_at = ?
         WHERE id = ?`,
        [
          dto.keyResultId,
          dto.identityId,
          dto.goalId,
          dto.value,
          dto.note,
          dto.authorship,
          dto.sourceType,
          dto.sourceId,
          dto.sourceVersion,
          dto.retractedAt ? encodeIsoInstant(dto.retractedAt) : null,
          encodeIsoInstant(dto.recordedAt),
          encodeIsoInstant(dto.updatedAt),
          dto.id,
        ],
      );
    } else {
      await this.db.execute(
        `INSERT INTO goal_records (
           id, key_result_id, identity_id, goal_id, value, note, authorship, source_type, source_id,
           source_version, retracted_at, recorded_at, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          dto.id,
          dto.keyResultId,
          dto.identityId,
          dto.goalId,
          dto.value,
          dto.note,
          dto.authorship,
          dto.sourceType,
          dto.sourceId,
          dto.sourceVersion,
          dto.retractedAt ? encodeIsoInstant(dto.retractedAt) : null,
          encodeIsoInstant(dto.recordedAt),
          encodeIsoInstant(dto.createdAt),
          encodeIsoInstant(dto.updatedAt),
        ],
      );
    }
  }

  async findByIdForIdentity(identityId: string, recordId: string): Promise<GoalRecord | null> {
    const row = await this.db.getOptional<Record<string, unknown>>(
      `SELECT * FROM goal_records WHERE id = ? AND identity_id = ? LIMIT 1`,
      [recordId, identityId],
    );
    return row ? PowerSyncGoalRecordMapper.toDomain(row) : null;
  }

  async delete(identityId: string, recordId: string): Promise<void> {
    const existing = await this.findByIdForIdentity(identityId, recordId);
    if (!existing) {
      throw new Error('Goal record not found for the current identity.');
    }
    await this.db.execute(`DELETE FROM goal_records WHERE id = ? AND identity_id = ?`, [
      recordId,
      identityId,
    ]);
  }

  async deleteMany(identityId: string, recordIds: string[]): Promise<void> {
    if (recordIds.length === 0) return;
    const placeholders = recordIds.map(() => '?').join(', ');
    await this.db.execute(
      `DELETE FROM goal_records WHERE identity_id = ? AND id IN (${placeholders})`,
      [identityId, ...recordIds],
    );
  }

  async findRetraction(
    identityId: string,
    sourceType: GoalRecordSourceTypeValue,
    sourceId: string,
  ): Promise<GoalContributionRetraction | null> {
    const row = await this.db.getOptional<Record<string, unknown>>(
      `SELECT * FROM goal_contribution_retractions
       WHERE identity_id = ? AND source_type = ? AND source_id = ?
       LIMIT 1`,
      [identityId, sourceType, sourceId],
    );
    if (!row) return null;
    return {
      id: String(row.id),
      identityId: String(row.identity_id),
      sourceType: String(row.source_type) as GoalRecordSourceTypeValue,
      sourceId: String(row.source_id),
      sourceVersion: Number(row.source_version ?? 0),
      retractedAt: row.retracted_at ? decodeRetractedAt(String(row.retracted_at)) : 0,
    };
  }

  async saveRetraction(retraction: GoalContributionRetraction): Promise<void> {
    const existing = await this.findRetraction(
      retraction.identityId,
      retraction.sourceType,
      retraction.sourceId,
    );
    if (existing && existing.sourceVersion >= retraction.sourceVersion) return;
    const now = encodeIsoInstant(Date.now());
    if (existing) {
      await this.db.execute(
        `UPDATE goal_contribution_retractions
         SET source_version = ?, retracted_at = ?, updated_at = ?
         WHERE id = ?`,
        [retraction.sourceVersion, encodeIsoInstant(retraction.retractedAt), now, existing.id],
      );
    } else {
      await this.db.execute(
        `INSERT INTO goal_contribution_retractions (
           id, identity_id, source_type, source_id, source_version, retracted_at,
           created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          retraction.id,
          retraction.identityId,
          retraction.sourceType,
          retraction.sourceId,
          retraction.sourceVersion,
          encodeIsoInstant(retraction.retractedAt),
          now,
          now,
        ],
      );
    }
  }

  async updateKeyResultCurrentValueCache(
    identityId: string,
    keyResultId: string,
    currentValue: number,
  ): Promise<void> {
    await this.db.execute(
      `UPDATE key_results SET current_value = ? WHERE id = ? AND identity_id = ?`,
      [currentValue, keyResultId, identityId],
    );
  }

  // Mapping lives in mappers/powersync-goal-record.mapper.ts
}

function decodeRetractedAt(value: string): number {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : Number(value) || 0;
}
