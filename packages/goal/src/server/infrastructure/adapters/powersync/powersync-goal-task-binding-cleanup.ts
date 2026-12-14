import type { IElectronDatabaseTransaction } from '@memoflow/desktop-contracts';
import type { GoalTaskBindingCleanupPort } from '../../../application/ports/goal-task-binding-cleanup.port';

const MATCH_CLAUSE = `identity_id = ? AND (goal_id = ? OR key_result_id IN
  (SELECT id FROM key_results WHERE identity_id = ? AND goal_id = ?))`;

/** Transaction-scoped TaskPlan unbinding used by permanent Goal deletion. */
export class PowerSyncGoalTaskBindingCleanupCapability implements GoalTaskBindingCleanupPort {
  constructor(private readonly db: IElectronDatabaseTransaction) {}

  async unbindTaskPlans(identityId: string, goalId: string): Promise<number> {
    const params = [identityId, goalId, identityId, goalId];
    const before = await this.db.get<{ count: number }>(
      `SELECT COUNT(*) AS count FROM task_plans WHERE ${MATCH_CLAUSE}`,
      params,
    );
    await this.db.execute(
      `UPDATE task_plans SET key_result_id = NULL, goal_id = NULL,
         goal_progress_mode = NULL, goal_progress_trigger = NULL,
         goal_record_value = NULL, goal_suggested_value = NULL,
         version = version + 1, updated_at = ?
       WHERE ${MATCH_CLAUSE}`,
      [new Date().toISOString(), ...params],
    );
    return Number(before.count);
  }
}
