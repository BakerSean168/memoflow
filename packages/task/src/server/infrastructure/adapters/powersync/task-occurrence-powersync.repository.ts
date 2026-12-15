import type { Ymd } from '@memoflow/shared-primitives';
import type { IElectronDatabase, IElectronDatabaseTransaction } from '@memoflow/desktop-contracts';
import { RETIRED_TASK_SLOT, type TaskOccurrenceStatus } from '@memoflow/task-contracts';
import { AggregateRepositoryBase, createEventBusAdapter, type IEventBus } from '@memoflow/patterns';
import { eventBus } from '@memoflow/utils/domain';
import { TaskOccurrence } from '../../../domain/aggregates/task-occurrence';
import { OptimisticConcurrencyError } from '../../../domain/errors/optimistic-concurrency.error';
import type {
  ITaskOccurrenceRepository,
  TaskPlanOccurrenceStats,
  TaskPlanStatsWindow,
  TaskOccurrenceStatusCounts,
} from '../../../domain/repositories/i-task-occurrence-repository';
import {
  PowerSyncTaskOccurrenceMapper,
  type PowerSyncTaskOccurrenceRow,
} from './mappers/powersync-task-occurrence.mapper';

const eventBusAdapter = createEventBusAdapter(eventBus);

export class PowerSyncTaskOccurrenceRepository
  extends AggregateRepositoryBase<TaskOccurrence>
  implements ITaskOccurrenceRepository
{
  constructor(
    private readonly db: IElectronDatabaseTransaction,
    eventBus: IEventBus = eventBusAdapter,
  ) {
    super(eventBus);
  }

  protected async persist(occurrence: TaskOccurrence): Promise<void> {
    if ('writeTransaction' in this.db) {
      await (this.db as IElectronDatabase).writeTransaction((tx) =>
        new PowerSyncTaskOccurrenceRepository(tx, this.eventBus).persist(occurrence),
      );
      return;
    }

    const data = PowerSyncTaskOccurrenceMapper.toPersistence(occurrence);
    const existing = await this.db.getOptional<{ id: string; version: number }>(
      'SELECT id, version FROM task_occurrences WHERE id = ? LIMIT 1',
      [data.id],
    );

    if (!existing) {
      const duplicate = await this.db.getOptional<{ id: string }>(
        'SELECT id FROM task_occurrences WHERE plan_id = ? AND identity_id = ? AND occurrence_key = ? AND deleted_at IS NULL LIMIT 1',
        [data.planId, data.identityId, data.occurrenceKey],
      );
      if (duplicate) return;
    }

    if (existing) {
      const expectedVersion = data.version - 1;
      // PowerSync view writes report zero rowsAffected even when the CAS succeeds.
      const matching = await this.db.getOptional<{ version: number }>(
        'SELECT version FROM task_occurrences WHERE id = ? AND identity_id = ? AND version = ? LIMIT 1',
        [data.id, data.identityId, expectedVersion],
      );
      if (!matching) {
        const current = await this.db.getOptional<{ version: number }>(
          'SELECT version FROM task_occurrences WHERE id = ? AND identity_id = ? LIMIT 1',
          [data.id, data.identityId],
        );
        throw new OptimisticConcurrencyError(
          'TaskOccurrence',
          data.id,
          expectedVersion,
          current?.version ?? existing.version,
        );
      }
      await this.db.execute(
        `UPDATE task_occurrences
         SET plan_id = ?,
             identity_id = ?,
             occurrence_key = ?,
             schedule_date = ?,
             schedule_timing = ?,
             importance_snapshot = ?,
             status = ?,
             actual_start_at = ?,
             result = ?,
             checklist_state = ?,
             version = ?,
             updated_at = ?,
             deleted_at = ?
         WHERE id = ? AND identity_id = ? AND version = ?`,
        [
          data.planId,
          data.identityId,
          data.occurrenceKey,
          data.scheduleDate,
          data.scheduleTiming,
          data.importanceSnapshot,
          data.status,
          data.actualStartAt,
          data.result,
          data.checklistState,
          data.version,
          data.updatedAt,
          data.deletedAt,
          data.id,
          data.identityId,
          expectedVersion,
        ],
      );
      return;
    }

    await this.db.execute(
      `INSERT INTO task_occurrences (
        id, plan_id, identity_id, occurrence_key, schedule_date, schedule_timing,
        importance_snapshot, status, actual_start_at, result, checklist_state,
        version, created_at, updated_at, deleted_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        data.id,
        data.planId,
        data.identityId,
        data.occurrenceKey,
        data.scheduleDate,
        data.scheduleTiming,
        data.importanceSnapshot,
        data.status,
        data.actualStartAt,
        data.result,
        data.checklistState,
        data.version,
        data.createdAt,
        data.updatedAt,
        data.deletedAt,
      ],
    );
  }

  async savePlanSchedule(occurrence: TaskOccurrence): Promise<void> {
    const row = PowerSyncTaskOccurrenceMapper.toPersistence(occurrence);
    await this.db.execute(
      `UPDATE task_occurrences SET schedule_date=?, schedule_timing=?, importance_snapshot=?, updated_at=?
       WHERE id=? AND identity_id=? AND version=? AND status=? AND deleted_at IS NULL`,
      [
        row.scheduleDate,
        row.scheduleTiming,
        row.importanceSnapshot,
        row.updatedAt,
        row.id,
        row.identityId,
        row.version,
        row.status,
      ],
    );
  }

  async saveMany(occurrences: TaskOccurrence[]): Promise<void> {
    for (const occurrence of occurrences) {
      if (occurrence.version === 1) {
        const existing = await this.db.getOptional<{ id: string; status: string }>(
          'SELECT id, status FROM task_occurrences WHERE plan_id = ? AND identity_id = ? AND occurrence_key = ? LIMIT 1',
          [String(occurrence.planId), String(occurrence.identityId), occurrence.occurrenceKey],
        );
        if (existing) {
          // Replace only a schedule retirement, never an execution or a user
          // tombstone. The execution clock is independent of materialization.
          if (existing.status === RETIRED_TASK_SLOT) {
            const data = PowerSyncTaskOccurrenceMapper.toPersistence(occurrence);
            await this.db.execute(
              `UPDATE task_occurrences SET status='Pending', deleted_at=NULL,
                schedule_date=?, schedule_timing=?, importance_snapshot=?,
                actual_start_at=NULL, checklist_state=?, updated_at=?
               WHERE id=? AND identity_id=? AND status=? AND deleted_at IS NOT NULL`,
              [
                data.scheduleDate,
                data.scheduleTiming,
                data.importanceSnapshot,
                data.checklistState,
                data.updatedAt,
                existing.id,
                data.identityId,
                RETIRED_TASK_SLOT,
              ],
            );
          }
          continue;
        }
      }
      await this.save(occurrence);
    }
  }

  async findByIdForIdentity(identityId: string, id: string): Promise<TaskOccurrence | null> {
    const row = await this.db.getOptional<PowerSyncTaskOccurrenceRow>(
      'SELECT * FROM task_occurrences WHERE id = ? AND identity_id = ? AND deleted_at IS NULL LIMIT 1',
      [id, identityId],
    );
    return row ? PowerSyncTaskOccurrenceMapper.toDomain(row) : null;
  }

  async findByPlanId(
    planId: string,
    identityId: string,
    scope: 'visible' | 'facts' = 'visible',
  ): Promise<TaskOccurrence[]> {
    return this.query(
      scope === 'facts'
        ? 'SELECT * FROM task_occurrences WHERE plan_id = ? AND identity_id = ? AND status <> ? ORDER BY schedule_date DESC'
        : 'SELECT * FROM task_occurrences WHERE plan_id = ? AND identity_id = ? AND deleted_at IS NULL ORDER BY schedule_date DESC',
      scope === 'facts' ? [planId, identityId, RETIRED_TASK_SLOT] : [planId, identityId],
    );
  }

  async findByIdentityId(identityId: string): Promise<TaskOccurrence[]> {
    return this.query(
      'SELECT * FROM task_occurrences WHERE identity_id = ? AND deleted_at IS NULL ORDER BY schedule_date DESC',
      [identityId],
    );
  }

  async findByDateRange(
    identityId: string,
    startDate: Ymd,
    endDate: Ymd,
  ): Promise<TaskOccurrence[]> {
    return this.query(
      'SELECT * FROM task_occurrences WHERE identity_id = ? AND schedule_date >= ? AND schedule_date <= ? AND deleted_at IS NULL ORDER BY schedule_date ASC',
      [identityId, startDate, endDate],
    );
  }

  async findByStatus(identityId: string, status: TaskOccurrenceStatus): Promise<TaskOccurrence[]> {
    return this.query(
      'SELECT * FROM task_occurrences WHERE identity_id = ? AND status = ? AND deleted_at IS NULL ORDER BY schedule_date DESC',
      [identityId, status],
    );
  }

  async findOpenBeforeDate(identityId: string, beforeDate: Ymd): Promise<TaskOccurrence[]> {
    return this.query(
      `SELECT * FROM task_occurrences
       WHERE identity_id = ? AND schedule_date < ?
         AND status IN ('Pending', 'InProgress') AND deleted_at IS NULL
       ORDER BY schedule_date ASC`,
      [identityId, beforeDate],
    );
  }

  async findCompletedBeforeDateInWindow(
    identityId: string,
    beforeDate: Ymd,
    _windowStartMs: number,
    _windowEndMs: number,
  ): Promise<TaskOccurrence[]> {
    return this.query(
      `SELECT * FROM task_occurrences
       WHERE identity_id = ? AND schedule_date < ?
         AND status = 'Completed'
         AND deleted_at IS NULL
       ORDER BY updated_at DESC
       LIMIT 100`,
      [identityId, beforeDate],
    );
  }

  async deleteMany(identityId: string, ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    const placeholders = ids.map(() => '?').join(', ');
    await this.db.execute(
      `UPDATE task_occurrences SET status = ?, deleted_at = ?
       WHERE identity_id = ? AND id IN (${placeholders}) AND status = 'Pending' AND deleted_at IS NULL`,
      [RETIRED_TASK_SLOT, new Date().toISOString(), identityId, ...ids],
    );
  }

  async deleteByPlanId(planId: string, identityId: string): Promise<void> {
    await this.db.execute('DELETE FROM task_occurrences WHERE plan_id = ? AND identity_id = ?', [
      planId,
      identityId,
    ]);
  }

  async countFutureOccurrences(planId: string, identityId: string, fromDate: Ymd): Promise<number> {
    const row = await this.db.get<{ count: number }>(
      'SELECT COUNT(*) as count FROM task_occurrences WHERE plan_id = ? AND identity_id = ? AND schedule_date >= ? AND deleted_at IS NULL',
      [planId, identityId, fromDate],
    );
    return Number(row.count ?? 0);
  }

  async findByPlanIdAndDateRange(
    planId: string,
    identityId: string,
    startDate: Ymd,
    endDate: Ymd,
  ): Promise<TaskOccurrence[]> {
    return this.query(
      'SELECT * FROM task_occurrences WHERE plan_id = ? AND identity_id = ? AND schedule_date >= ? AND schedule_date <= ? AND deleted_at IS NULL ORDER BY schedule_date ASC',
      [planId, identityId, startDate, endDate],
    );
  }

  async getPlanStats(
    planIds: string[],
    identityId: string,
    window: TaskPlanStatsWindow,
  ): Promise<Record<string, TaskPlanOccurrenceStats>> {
    if (planIds.length === 0) return {};
    const placeholders = planIds.map(() => '?').join(', ');
    const rows = await this.db.getAll<{
      planId: string;
      occurrenceCount: number;
      completedOccurrenceCount: number;
      pendingOccurrenceCount: number;
      dueOccurrenceCount: number;
      completedDueOccurrenceCount: number;
      actionableDueOccurrenceCount: number;
      futurePendingOccurrenceCount: number;
      singleOccurrenceStatus: TaskOccurrenceStatus | null;
    }>(
      `SELECT plan_id as planId,
              COUNT(*) as occurrenceCount,
              SUM(CASE WHEN status = 'Completed' THEN 1 ELSE 0 END) as completedOccurrenceCount,
              SUM(CASE WHEN status = 'Pending' THEN 1 ELSE 0 END) as pendingOccurrenceCount,
              SUM(CASE WHEN schedule_date >= ? AND schedule_date <= ? THEN 1 ELSE 0 END) as dueOccurrenceCount,
              SUM(CASE WHEN status = 'Completed' AND schedule_date >= ? AND schedule_date <= ? THEN 1 ELSE 0 END) as completedDueOccurrenceCount,
              SUM(CASE WHEN schedule_date >= ? AND schedule_date <= ? AND status NOT IN ('Missed', 'Skipped') THEN 1 ELSE 0 END) as actionableDueOccurrenceCount,
              SUM(CASE WHEN status = 'Pending' AND schedule_date > ? THEN 1 ELSE 0 END) as futurePendingOccurrenceCount,
              CASE WHEN COUNT(*) = 1 THEN MAX(status) ELSE NULL END as singleOccurrenceStatus
         FROM task_occurrences
        WHERE plan_id IN (${placeholders}) AND identity_id = ? AND deleted_at IS NULL
        GROUP BY plan_id`,
      [
        window.windowStart,
        window.asOf,
        window.windowStart,
        window.asOf,
        window.windowStart,
        window.asOf,
        window.asOf,
        ...planIds,
        identityId,
      ],
    );

    const completionWindowDays = 30 as const;
    const stats: Record<string, TaskPlanOccurrenceStats> = {};
    for (const planId of planIds) {
      stats[planId] = {
        planId,
        occurrenceCount: 0,
        completedOccurrenceCount: 0,
        pendingOccurrenceCount: 0,
        dueOccurrenceCount: 0,
        completedDueOccurrenceCount: 0,
        completionWindowDays,
        futurePendingOccurrenceCount: 0,
        singleOccurrenceStatus: null,
        completionRate: 0,
      };
    }
    for (const row of rows) {
      const stat = stats[row.planId];
      if (!stat) continue;
      stat.occurrenceCount = Number(row.occurrenceCount ?? 0);
      stat.completedOccurrenceCount = Number(row.completedOccurrenceCount ?? 0);
      stat.pendingOccurrenceCount = Number(row.pendingOccurrenceCount ?? 0);
      stat.dueOccurrenceCount = Number(row.dueOccurrenceCount ?? 0);
      stat.completedDueOccurrenceCount = Number(row.completedDueOccurrenceCount ?? 0);
      stat.futurePendingOccurrenceCount = Number(row.futurePendingOccurrenceCount ?? 0);
      stat.singleOccurrenceStatus = row.singleOccurrenceStatus ?? null;
      const actionableDueOccurrenceCount = Number(row.actionableDueOccurrenceCount ?? 0);
      stat.completionRate =
        actionableDueOccurrenceCount > 0
          ? Math.round((stat.completedDueOccurrenceCount / actionableDueOccurrenceCount) * 100)
          : 0;
    }
    return stats;
  }

  async getStatusCountsForPlan(
    planId: string,
    identityId: string,
  ): Promise<TaskOccurrenceStatusCounts> {
    const rows = await this.db.getAll<{ status: TaskOccurrenceStatus; count: number }>(
      `SELECT status, COUNT(*) as count FROM task_occurrences
       WHERE plan_id = ? AND identity_id = ? AND deleted_at IS NULL GROUP BY status`,
      [planId, identityId],
    );
    const counts: TaskOccurrenceStatusCounts = {
      total: 0,
      completed: 0,
      missed: 0,
      skipped: 0,
      pending: 0,
      inProgress: 0,
    };
    for (const row of rows) {
      const count = Number(row.count ?? 0);
      counts.total += count;
      if (row.status === 'Completed') counts.completed = count;
      if (row.status === 'Missed') counts.missed = count;
      if (row.status === 'Skipped') counts.skipped = count;
      if (row.status === 'Pending') counts.pending = count;
      if (row.status === 'InProgress') counts.inProgress = count;
    }
    return counts;
  }

  async findRecentByPlan(
    planId: string,
    identityId: string,
    limit: number,
  ): Promise<TaskOccurrence[]> {
    return this.query(
      'SELECT * FROM task_occurrences WHERE plan_id = ? AND identity_id = ? AND deleted_at IS NULL ORDER BY schedule_date DESC, updated_at DESC LIMIT ?',
      [planId, identityId, limit],
    );
  }

  async deleteIncompleteOccurrencesFrom(
    planId: string,
    identityId: string,
    fromDate: Ymd,
  ): Promise<number> {
    const before = await this.db.get<{ count: number }>(
      `SELECT COUNT(*) as count FROM task_occurrences
       WHERE plan_id = ? AND identity_id = ? AND schedule_date >= ?
         AND status IN ('Pending', 'InProgress') AND deleted_at IS NULL`,
      [planId, identityId, fromDate],
    );
    await this.db.execute(
      `UPDATE task_occurrences SET status = ?, deleted_at = ?
       WHERE plan_id = ? AND identity_id = ? AND schedule_date >= ?
         AND status IN ('Pending', 'InProgress') AND deleted_at IS NULL`,
      [RETIRED_TASK_SLOT, new Date().toISOString(), planId, identityId, fromDate],
    );
    return Number(before?.count ?? 0);
  }

  private async query(sql: string, params: unknown[]): Promise<TaskOccurrence[]> {
    const rows = await this.db.getAll<PowerSyncTaskOccurrenceRow>(sql, params);
    return rows.map((row) => PowerSyncTaskOccurrenceMapper.toDomain(row));
  }
}
