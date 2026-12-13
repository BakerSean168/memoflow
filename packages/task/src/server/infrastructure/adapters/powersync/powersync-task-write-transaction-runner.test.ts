import { ok } from '@memoflow/transport-contracts/result';
import { afterEach, describe, expect, it, vi } from 'vitest';
import '@memoflow/test-utils/helpers/result-matchers';
import type {
  IElectronDatabase,
  IElectronDatabaseQueryResult,
  IElectronDatabaseTransaction,
} from '@memoflow/desktop-contracts';
import { ImportanceLevel } from '@memoflow/shared-primitives';
import {
  TaskGoalBindingTrigger,
  TaskPlanOutcome,
  TaskPlanScheduleKind,
  TaskRecurrenceEndKind,
} from '@memoflow/task-contracts';
import { eventBus } from '@memoflow/utils/domain';
import { TaskPlan } from '../../../domain/aggregates/task-plan';
import { TaskOccurrenceId } from '../../../domain/value-objects';
import {
  anIdentityId,
  aDailyRecurrence,
  anAllDayTiming,
  canonicalTaskPlanScheduleForTest,
  TASK_TEST_TIME_CONTEXT,
  TASK_TEST_USER_TIME_CONTEXT_PORT,
} from '../../../../testing';
import { createTaskPowerSyncModule } from '../../powersync';
import { PowerSyncTaskOccurrenceRepository } from './task-occurrence-powersync.repository';
import { PowerSyncTaskWriteTransactionRunner } from './powersync-task-write-transaction-runner';

type TemplateRecord = { id: string };
type InstanceRecord = { id: string; planId: string };
type OutboxRecord = { id: string; payload: string };
type StateSnapshot = {
  plans: Map<string, TemplateRecord>;
  occurrences: Map<string, InstanceRecord>;
  outbox: Map<string, OutboxRecord>;
};

class FakePowerSyncTaskDb implements IElectronDatabase {
  failOutbox = false;
  private state: StateSnapshot = {
    plans: new Map(),
    occurrences: new Map(),
    outbox: new Map(),
  };

  get templateCount(): number {
    return this.state.plans.size;
  }

  get occurrenceCount(): number {
    return this.state.occurrences.size;
  }

  get outboxPayloads(): string[] {
    return Array.from(this.state.outbox.values(), (row) => row.payload);
  }

  get firstOccurrenceId(): string {
    return Array.from(this.state.occurrences.keys())[0];
  }

  get outboxCount(): number {
    return this.state.outbox.size;
  }

  async execute(sql: string, parameters?: unknown[]): Promise<IElectronDatabaseQueryResult> {
    return this.executeAgainst(this.state, sql, parameters);
  }

  async getAll<T>(_sql: string, _parameters?: unknown[]): Promise<T[]> {
    return [] as T[];
  }

  async getOptional<T>(sql: string, parameters?: unknown[]): Promise<T | null> {
    return this.getOptionalAgainst(this.state, sql, parameters);
  }

  async get<T>(sql: string, parameters?: unknown[]): Promise<T> {
    const row = await this.getOptional<T>(sql, parameters);
    if (row === null) {
      throw new Error(`No row found for query: ${sql}`);
    }

    return row;
  }

  async writeTransaction<T>(
    callback: (tx: IElectronDatabaseTransaction) => Promise<T>,
  ): Promise<T> {
    const staged = this.cloneState(this.state);
    const tx: IElectronDatabaseTransaction = {
      execute: (sql, parameters) => this.executeAgainst(staged, sql, parameters),
      getAll: async <T>() => [] as T[],
      getOptional: <T>(sql: string, parameters?: unknown[]) =>
        this.getOptionalAgainst<T>(staged, sql, parameters),
      get: async <T>(sql: string, parameters?: unknown[]) => {
        const row = await this.getOptionalAgainst<T>(staged, sql, parameters);
        if (row === null) {
          throw new Error(`No row found for query: ${sql}`);
        }

        return row;
      },
    };

    const result = await callback(tx);
    this.state = staged;
    return result;
  }

  private cloneState(source: StateSnapshot): StateSnapshot {
    return {
      plans: new Map(source.plans),
      occurrences: new Map(source.occurrences),
      outbox: new Map(source.outbox),
    };
  }

  private async executeAgainst(
    state: StateSnapshot,
    sql: string,
    parameters?: unknown[],
  ): Promise<IElectronDatabaseQueryResult> {
    if (sql.includes('INSERT OR IGNORE INTO task_goal_outbox')) {
      expect(sql).toContain('task_goal_outbox (id, identity_id');
      expect(sql).not.toContain('event_id');
      if (this.failOutbox) {
        throw new Error('PowerSync outbox write failure simulation');
      }
      const id = String(parameters?.[0]);
      const columns = sql
        .slice(sql.indexOf('(') + 1, sql.indexOf(')'))
        .split(',')
        .map((column) => column.trim());
      state.outbox.set(id, { id, payload: String(parameters?.[columns.indexOf('payload')]) });
      return { rowsAffected: 1 };
    }

    if (sql.includes('INSERT INTO task_plans')) {
      const id = String(parameters?.[0]);
      state.plans.set(id, { id, _params: parameters ?? [] });
      return { rowsAffected: 1 };
    }

    if (sql.includes('UPDATE task_plans')) {
      const id = String(parameters?.[(parameters?.length ?? 1) - 1]);
      state.plans.set(id, { id });
      return { rowsAffected: 1 };
    }

    if (sql.includes('DELETE FROM task_plans WHERE id = ?')) {
      state.plans.delete(String(parameters?.[0]));
      return { rowsAffected: 1 };
    }

    if (sql.includes('INSERT INTO task_occurrences')) {
      const id = String(parameters?.[0]);
      const planId = String(parameters?.[1]);
      const identityId = String(parameters?.[2]);
      const occurrenceKey = String(parameters?.[3]);
      const scheduleDate = String(parameters?.[4]);
      const scheduleTiming = String(parameters?.[5]);
      const importanceSnapshot = String(parameters?.[6]);
      const status = String(parameters?.[7]);
      state.occurrences.set(id, {
        id,
        plan_id: planId,
        identity_id: identityId,
        occurrence_key: occurrenceKey,
        schedule_date: scheduleDate,
        schedule_timing: scheduleTiming,
        importance_snapshot: importanceSnapshot,
        status,
        actual_start_at: parameters?.[8] ?? null,
        result: parameters?.[9] ?? null,
        checklist_state: parameters?.[10] ?? '[]',
        version: Number(parameters?.[11] ?? 1),
        created_at: String(parameters?.[12] ?? new Date().toISOString()),
        updated_at: String(parameters?.[13] ?? new Date().toISOString()),
        deleted_at: parameters?.[14] ?? null,
      });
      return { rowsAffected: 1 };
    }

    if (sql.includes('UPDATE task_occurrences')) {
      const id = String(parameters?.[13]);
      const existing = state.occurrences.get(id);
      if (existing) {
        const status =
          parameters?.[6] == null
            ? (existing as { status?: string }).status
            : String(parameters[6]);
        state.occurrences.set(id, {
          ...existing,
          plan_id: String(parameters?.[0]),
          identity_id: String(parameters?.[1]),
          occurrence_key: String(parameters?.[2]),
          schedule_date: String(parameters?.[3]),
          schedule_timing: String(parameters?.[4]),
          importance_snapshot: String(parameters?.[5]),
          status,
          actual_start_at: parameters?.[7] ?? null,
          result: parameters?.[8] ?? null,
          checklist_state: parameters?.[9] ?? '[]',
          version: Number(parameters?.[10] ?? 1),
          updated_at: String(parameters?.[11] ?? new Date().toISOString()),
          deleted_at: parameters?.[12] ?? null,
        });
      }
      return { rowsAffected: 1 };
    }

    if (sql.includes('DELETE FROM task_occurrences WHERE plan_id = ?')) {
      const planId = String(parameters?.[0]);
      for (const [id, record] of state.occurrences.entries()) {
        if (String((record as any).plan_id) === planId) state.occurrences.delete(id);
      }
      return { rowsAffected: 1 };
    }

    if (sql.includes('DELETE FROM task_occurrences WHERE id = ?')) {
      state.occurrences.delete(String(parameters?.[0]));
      return { rowsAffected: 1 };
    }

    if (sql.includes('DELETE FROM task_occurrences WHERE id IN')) {
      for (const id of parameters ?? []) {
        state.occurrences.delete(String(id));
      }
      return { rowsAffected: Array.isArray(parameters) ? parameters.length : 0 };
    }

    throw new Error(`Unsupported execute SQL in test double: ${sql}`);
  }

  private async getOptionalAgainst<T>(
    state: StateSnapshot,
    sql: string,
    parameters?: unknown[],
  ): Promise<T | null> {
    if (sql.includes('SELECT id FROM task_plans WHERE id = ?')) {
      const id = String(parameters?.[0]);
      return (state.plans.has(id) ? { id } : null) as T | null;
    }

    if (sql.includes('FROM task_plans WHERE id = ? AND identity_id = ?')) {
      const id = String(parameters?.[0]);
      const row = state.plans.get(id);
      if (row) {
        // Rebuild a row from the stored INSERT parameters so goal binding fields survive.
        const prm = (row as { _params?: unknown[] })._params ?? [];
        const rowShape: Record<string, unknown> = {
          id,
          identity_id: String(prm[1] ?? ''),
          name: String(prm[2] ?? ''),
          description: prm[3] ?? null,
          status: String(prm[4] ?? 'Active'),
          outcome: String(prm[5] ?? 'Open'),
          completion_policy: String(prm[6] ?? 'AllowCorrection'),
          closed_at: prm[7] ?? null,
          archived_at: prm[8] ?? null,
          abandoned_reason: prm[9] ?? null,
          importance: prm[10] == null ? null : String(prm[10]),
          schedule: prm[11],
          reminder_config: prm[12] ?? null,
          goal_id: prm[13] ?? null,
          key_result_id: prm[14] ?? null,
          goal_record_value: prm[15] ?? null,
          goal_progress_trigger: prm[16] ?? null,
          checklist: prm[17] ?? null,
          version: Number(prm[18] ?? 1),
          updated_at: prm[19] ?? new Date().toISOString(),
          deleted_at: prm[20] ?? null,
          goal_progress_mode: prm[21] ?? null,
          goal_suggested_value: prm[22] ?? null,
          created_at: prm[23] ?? new Date().toISOString(),
        };
        return rowShape as unknown as T;
      }
      return null;
    }

    if (
      sql.includes(
        'SELECT id FROM task_occurrences WHERE plan_id = ? AND identity_id = ? AND occurrence_key = ?',
      )
    ) {
      const [planId, identityId, occurrenceKey] = (parameters ?? []).map(String);
      const match = Array.from(state.occurrences.values()).find(
        (row) =>
          String((row as any).plan_id) === planId &&
          String((row as any).identity_id) === identityId &&
          String((row as any).occurrence_key) === occurrenceKey &&
          (row as any).deleted_at == null,
      ) as { id?: string } | undefined;
      return (match?.id ? { id: match.id } : null) as T | null;
    }

    if (sql.includes('SELECT id, version FROM task_occurrences WHERE id = ?')) {
      const row = state.occurrences.get(String(parameters?.[0]));
      return (
        row ? { id: row.id, version: (row as { version?: number }).version } : null
      ) as T | null;
    }

    if (sql.includes('SELECT id FROM task_occurrences WHERE id = ?')) {
      const id = String(parameters?.[0]);
      return (state.occurrences.has(id) ? { id } : null) as T | null;
    }

    if (sql.includes('SELECT status FROM task_occurrences WHERE id = ?')) {
      const id = String(parameters?.[0]);
      const row = state.occurrences.get(id);
      return (
        row ? { status: (row as { status?: string }).status ?? 'pending' } : null
      ) as T | null;
    }

    if (sql.includes('FROM task_occurrences WHERE id = ? AND identity_id = ?')) {
      const id = String(parameters?.[0]);
      const identityId = String(parameters?.[1]);
      const row = state.occurrences.get(id);
      if (row && (row as { identity_id?: string }).identity_id === identityId) {
        if (
          sql.includes('AND version = ?') &&
          (row as { version?: number }).version !== Number(parameters?.[2])
        )
          return null;
        return row as unknown as T;
      }
      return null;
    }

    return null;
  }
}

describe('PowerSyncTaskWriteTransactionRunner', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('publishes buffered domain events only after the write transaction commits', async () => {
    const db = new FakePowerSyncTaskDb();
    const runner = new PowerSyncTaskWriteTransactionRunner(db);
    const dispatchSpy = vi.spyOn(eventBus, 'dispatch').mockResolvedValue(undefined);
    const plan = TaskPlan.create({
      identityId: anIdentityId(),
      title: 'PowerSync write',
      schedule: canonicalTaskPlanScheduleForTest(
        TaskPlanScheduleKind.Recurring,
        Date.now(),
        anAllDayTiming(),
        aDailyRecurrence(),
        TASK_TEST_TIME_CONTEXT,
      ),
      importance: ImportanceLevel.Moderate,
    });

    let sentBeforeCommit = false;

    await runner.run(async ({ planRepository }) => {
      await planRepository.save(plan);
      sentBeforeCommit = dispatchSpy.mock.calls.length > 0;
    });

    expect(sentBeforeCommit).toBe(false);
    expect(db.templateCount).toBe(1);
    // W5 metadata contract: the reliable delivery adapter passes envelope metadata
    // (aggregateId / occurredAt / optional idempotencyKey) as the 3rd arg.
    expect(dispatchSpy).toHaveBeenCalledWith(
      'task:created',
      expect.objectContaining({ planId: plan.id }),
      expect.objectContaining({
        aggregateId: expect.any(String),
        occurredAt: expect.any(Date),
      }),
    );
  });

  it('rolls back task module writes and publishes nothing when occurrence persistence fails', async () => {
    const db = new FakePowerSyncTaskDb();
    const module = createTaskPowerSyncModule(db, {
      userTimeContextPort: TASK_TEST_USER_TIME_CONTEXT_PORT,
      goalReadPort: {
        getKeyResultMeasurementContext: vi
          .fn()
          .mockResolvedValue(ok({ progress: { aggregationMethod: 'Sum' } })),
      },
    });
    const dispatchSpy = vi.spyOn(eventBus, 'dispatch').mockResolvedValue(undefined);
    vi.spyOn(PowerSyncTaskOccurrenceRepository.prototype, 'saveMany').mockRejectedValue(
      new Error('saveMany failed'),
    );

    const result = await module.api.createTaskPlan({
      identityId: anIdentityId(),
      name: 'Daily Review',
      schedule: canonicalTaskPlanScheduleForTest(
        TaskPlanScheduleKind.Recurring,
        Date.now(),
        anAllDayTiming(),
        aDailyRecurrence(),
        TASK_TEST_TIME_CONTEXT,
      ).toDTO(),
      importance: ImportanceLevel.Moderate,
    });

    expect(result).toBeErrorWithCode('INTERNAL_ERROR');
    expect(db.templateCount).toBe(0);
    expect(db.occurrenceCount).toBe(0);
    expect(dispatchSpy).not.toHaveBeenCalled();

    module.dispose();
  });

  it('persists PlanCompletion outcome settlement through the same PowerSync transaction boundary', async () => {
    const db = new FakePowerSyncTaskDb();
    const module = createTaskPowerSyncModule(db, {
      userTimeContextPort: TASK_TEST_USER_TIME_CONTEXT_PORT,
      goalReadPort: {
        getKeyResultMeasurementContext: vi
          .fn()
          .mockResolvedValue(ok({ progress: { aggregationMethod: 'Sum' } })),
      },
    });
    const identityId = anIdentityId();
    const plan = TaskPlan.create({
      identityId,
      title: 'PowerSync finite plan',
      schedule: canonicalTaskPlanScheduleForTest(
        TaskPlanScheduleKind.Recurring,
        Date.now(),
        anAllDayTiming(),
        { ...aDailyRecurrence(), end: { kind: TaskRecurrenceEndKind.Count, count: 15 } },
        TASK_TEST_TIME_CONTEXT,
      ),
      importance: ImportanceLevel.Moderate,
      goalBinding: {
        goalId: 'goal-1',
        keyResultId: 'kr-1',
        contribution: { value: 1, trigger: TaskGoalBindingTrigger.PlanCompletion },
      },
    });
    const runner = new PowerSyncTaskWriteTransactionRunner(db);
    await expect(
      runner.run(({ planRepository }) => planRepository!.saveOutcomeProjection(plan)),
    ).rejects.toMatchObject({ name: 'OptimisticConcurrencyError' });
    expect(db.templateCount).toBe(0);
    expect(db.outboxCount).toBe(0);

    await module.taskPlanRepository.save(plan);
    await runner.run(async ({ planRepository }) => {
      plan.applyPlanOutcome(TaskPlanOutcome.Succeeded, {
        triggeringTaskOccurrenceId: TaskOccurrenceId.generate(),
        settlement: {
          version: 1,
          recordedAt: 1000,
          snapshot: { taskTitle: plan.title, goalBinding: plan.goalBinding!.toDTO() },
        },
      });
      await planRepository!.saveOutcomeProjection(plan);
    });

    expect(db.outboxCount).toBe(1);
    module.dispose();
  });

  it.each(['Fixed', 'Prompt'] as const)(
    'rolls back %s occurrence and outbox together when append fails',
    async (mode) => {
      const db = new FakePowerSyncTaskDb();
      const module = createTaskPowerSyncModule(db, {
        userTimeContextPort: TASK_TEST_USER_TIME_CONTEXT_PORT,
        goalReadPort: {
          getKeyResultMeasurementContext: vi
            .fn()
            .mockResolvedValue(ok({ progress: { aggregationMethod: 'Sum' } })),
        },
      });
      const dispatchSpy = vi.spyOn(eventBus, 'dispatch').mockResolvedValue(undefined);

      const identityId = anIdentityId();
      const createRes = await module.api.createTaskPlan({
        identityId,
        name: 'Goal Task',
        schedule: canonicalTaskPlanScheduleForTest(
          TaskPlanScheduleKind.Recurring,
          Date.now(),
          anAllDayTiming(),
          aDailyRecurrence(),
          TASK_TEST_TIME_CONTEXT,
        ).toDTO(),
        importance: ImportanceLevel.Moderate,
        goalBinding: {
          goalId: 'goal-1',
          keyResultId: 'kr-1',
          progressRule:
            mode === 'Prompt'
              ? { mode: 'Prompt', trigger: 'EachCompletion', suggestedValue: 99 }
              : { mode: 'Fixed', value: 1, trigger: TaskGoalBindingTrigger.EachCompletion },
        },
      });
      expect(createRes.ok).toBe(true);
      if (!createRes.ok) return;

      expect(db.occurrenceCount).toBeGreaterThan(0);
      const occurrenceId = db.firstOccurrenceId;

      dispatchSpy.mockClear();

      db.failOutbox = true;

      const result = await module.api.completeTaskOccurrence(
        occurrenceId,
        identityId,
        mode === 'Prompt' ? { goalMeasurement: { value: 0, note: 'Measured' } } : undefined,
      );

      expect(result).toBeErrorWithCode('INTERNAL_ERROR');
      expect(db.templateCount).toBe(1);
      expect(db.outboxCount).toBe(0);
      expect(dispatchSpy).not.toHaveBeenCalled();

      // The completed occurrence must have ROLLED BACK to its pre-complete status
      const instanceRow = await db.getOptional<{ status: string }>(
        'SELECT status FROM task_occurrences WHERE id = ?',
        [occurrenceId],
      );
      expect(instanceRow?.status).toBe('Pending');

      module.dispose();
    },
  );
  it.each([0, -2, undefined])(
    'commits Prompt completion with optional fact %s in one transaction',
    async (value) => {
      const mode = 'Prompt';
      const db = new FakePowerSyncTaskDb();
      const module = createTaskPowerSyncModule(db, {
        userTimeContextPort: TASK_TEST_USER_TIME_CONTEXT_PORT,
        goalReadPort: {
          getKeyResultMeasurementContext: vi
            .fn()
            .mockResolvedValue(ok({ progress: { aggregationMethod: 'Sum' } })),
        },
      });
      const dispatchSpy = vi.spyOn(eventBus, 'dispatch').mockResolvedValue(undefined);

      const identityId = anIdentityId();
      const createRes = await module.api.createTaskPlan({
        identityId,
        name: 'Goal Task',
        schedule: canonicalTaskPlanScheduleForTest(
          TaskPlanScheduleKind.Recurring,
          Date.now(),
          anAllDayTiming(),
          aDailyRecurrence(),
          TASK_TEST_TIME_CONTEXT,
        ).toDTO(),
        importance: ImportanceLevel.Moderate,
        goalBinding: {
          goalId: 'goal-1',
          keyResultId: 'kr-1',
          progressRule:
            mode === 'Prompt'
              ? { mode: 'Prompt', trigger: 'EachCompletion', suggestedValue: 99 }
              : { mode: 'Fixed', value: 1, trigger: TaskGoalBindingTrigger.EachCompletion },
        },
      });
      expect(createRes.ok).toBe(true);
      if (!createRes.ok) return;

      expect(db.occurrenceCount).toBeGreaterThan(0);
      const occurrenceId = db.firstOccurrenceId;

      dispatchSpy.mockClear();

      const result = await module.api.completeTaskOccurrence(
        occurrenceId,
        identityId,
        value === undefined
          ? { note: 'Task only' }
          : { note: 'Task note', goalMeasurement: { value, note: 'Measured' } },
      );
      expect(result).toBeOk();
      const row = await db.getOptional<{ status: string }>(
        'SELECT status FROM task_occurrences WHERE id = ?',
        [occurrenceId],
      );
      expect(row?.status).toBe('Completed');
      expect(db.outboxCount).toBe(value === undefined ? 0 : 1);
      if (value !== undefined)
        expect(JSON.parse(db.outboxPayloads[0])).toMatchObject({
          recordingMode: 'PromptedUserMeasurement',
          value,
          note: 'Measured',
          source: { type: 'TaskOccurrence', id: occurrenceId },
        });
      module.dispose();
    },
  );
});
