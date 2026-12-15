import type { TimeContext, UserTimeContextPort } from '@memoflow/time';
import { taskTimingDueAt } from '../../../domain/value-objects/task-timing-conversion';
import type { IElectronDatabase } from '@memoflow/desktop-contracts';
import {
  GoalTaskBindingQueryInputSchema,
  type GoalDependencyReadPort,
  type GoalTaskBindingQueryInput,
} from '@memoflow/reliable-messaging-contracts';
import {
  TaskGoalContextItemSchema,
  TaskGoalContextPageRequestSchema,
  TaskGoalContextPageSchema,
  TaskGoalContextSummarySchema,
  TaskPlanScheduleSchema,
  type TaskGoalContextPage,
  type TaskGoalContextPageRequest,
  type TaskGoalContextSummary,
} from '@memoflow/task-contracts';
import type { TaskGoalContextReadPort } from '../../../application/ports';

interface ContextRow {
  id: string;
  name: string;
  status: string;
  outcome: string;
  schedule: string;
  key_result_id: string | null;
  goal_record_value: number | null;
  goal_progress_trigger: string | null;
}

function toContextItem(row: ContextRow, time: TimeContext) {
  const schedule = TaskPlanScheduleSchema.parse(JSON.parse(row.schedule));
  return TaskGoalContextItemSchema.parse({
    taskPlanId: row.id,
    name: row.name,
    status: row.status,
    outcome: row.outcome,
    dueAt:
      schedule.kind === 'OneTime' ? taskTimingDueAt(schedule.timing, schedule.date, time) : null,
    keyResultId: row.key_result_id,
    hasContribution: row.goal_record_value != null && row.goal_progress_trigger != null,
  });
}

export class PowerSyncTaskBindingReadPort
  implements GoalDependencyReadPort, TaskGoalContextReadPort
{
  constructor(
    private readonly db: IElectronDatabase,
    private readonly time: UserTimeContextPort,
  ) {}

  async checkActiveTaskBindings(input: GoalTaskBindingQueryInput): Promise<{
    hasActiveBindings: boolean;
    activeCount: number;
    activeBindings: { taskPlanId: string; title: string; status: string }[];
  }> {
    const validated = GoalTaskBindingQueryInputSchema.parse(input);
    // Only live (Active/Paused) bindings block Goal soft-delete; Closed plans
    // are history and may keep pointing at the Goal/KR until permanent delete
    // unbinds them (see PermanentlyDeleteGoalUseCase).
    const rows = await this.db.getAll<{ id: string; name: string; status: string }>(
      "SELECT id, name, status FROM task_plans WHERE identity_id = ? AND goal_id = ? AND deleted_at IS NULL AND status != 'Closed' ORDER BY created_at DESC, id DESC",
      [validated.identityId, validated.goalId],
    );
    const activeBindings = rows.map((row) => ({
      taskPlanId: row.id,
      title: row.name,
      status: row.status,
    }));
    return {
      hasActiveBindings: activeBindings.length > 0,
      activeCount: activeBindings.length,
      activeBindings,
    };
  }

  async listTasksByGoal(
    identityId: string,
    goalId: string,
    page: TaskGoalContextPageRequest = {},
  ): Promise<TaskGoalContextPage> {
    const input = GoalTaskBindingQueryInputSchema.parse({ identityId, goalId });
    return this.listContextPage(
      input.identityId,
      input.goalId,
      null,
      TaskGoalContextPageRequestSchema.parse(page),
    );
  }

  async listTasksByKeyResult(
    identityId: string,
    goalId: string,
    keyResultId: string,
    page: TaskGoalContextPageRequest = {},
  ): Promise<TaskGoalContextPage> {
    const input = GoalTaskBindingQueryInputSchema.parse({ identityId, goalId });
    const parsedKeyResultId = String(keyResultId).trim();
    if (!parsedKeyResultId) throw new TypeError('keyResultId is required');
    return this.listContextPage(
      input.identityId,
      input.goalId,
      parsedKeyResultId,
      TaskGoalContextPageRequestSchema.parse(page),
    );
  }

  private async listContextPage(
    identityId: string,
    goalId: string,
    keyResultId: string | null,
    paging: { limit: number; offset: number },
  ): Promise<TaskGoalContextPage> {
    const keyResultClause = keyResultId === null ? '' : ' AND key_result_id = ?';
    const params: unknown[] = [identityId, goalId];
    if (keyResultId !== null) params.push(keyResultId);
    const rows = await this.db.getAll<ContextRow>(
      `SELECT id, name, status, outcome, schedule, key_result_id, goal_record_value, goal_progress_trigger
       FROM task_plans
       WHERE identity_id = ? AND goal_id = ?${keyResultClause} AND deleted_at IS NULL
       ORDER BY created_at DESC, id DESC
       LIMIT ? OFFSET ?`,
      [...params, paging.limit, paging.offset],
    );
    const counts = await this.db.getAll<{ count: number }>(
      `SELECT COUNT(*) as count FROM task_plans
       WHERE identity_id = ? AND goal_id = ?${keyResultClause} AND deleted_at IS NULL`,
      params,
    );
    const time = rows.length ? await this.time.getUserTimeContext(identityId) : null;
    return TaskGoalContextPageSchema.parse({
      items: time ? rows.map((row) => toContextItem(row, time)) : [],
      total: Number(counts[0]?.count ?? 0),
      limit: paging.limit,
      offset: paging.offset,
    });
  }

  async getTaskGoalContextSummary(
    identityId: string,
    goalId: string,
  ): Promise<TaskGoalContextSummary> {
    const input = GoalTaskBindingQueryInputSchema.parse({ identityId, goalId });
    const [summaryRows, grouped] = await Promise.all([
      this.db.getAll<{
        total: number;
        active: number;
        completed: number;
        goal_level: number;
      }>(
        `SELECT
           COUNT(*) as total,
           SUM(CASE WHEN status = 'Active' THEN 1 ELSE 0 END) as active,
           SUM(CASE WHEN outcome = 'Succeeded' THEN 1 ELSE 0 END) as completed,
           SUM(CASE WHEN key_result_id IS NULL THEN 1 ELSE 0 END) as goal_level
         FROM task_plans
         WHERE identity_id = ? AND goal_id = ? AND deleted_at IS NULL`,
        [input.identityId, input.goalId],
      ),
      this.db.getAll<{ key_result_id: string; total: number; active: number }>(
        `SELECT
           key_result_id,
           COUNT(*) as total,
           SUM(CASE WHEN status = 'Active' THEN 1 ELSE 0 END) as active
         FROM task_plans
         WHERE identity_id = ? AND goal_id = ? AND key_result_id IS NOT NULL AND deleted_at IS NULL
         GROUP BY key_result_id
         ORDER BY key_result_id ASC`,
        [input.identityId, input.goalId],
      ),
    ]);
    const row = summaryRows[0];
    return TaskGoalContextSummarySchema.parse({
      total: Number(row?.total ?? 0),
      active: Number(row?.active ?? 0),
      completed: Number(row?.completed ?? 0),
      goalLevel: Number(row?.goal_level ?? 0),
      byKeyResult: grouped.map((group) => ({
        keyResultId: group.key_result_id,
        total: Number(group.total),
        active: Number(group.active),
      })),
    });
  }
}
