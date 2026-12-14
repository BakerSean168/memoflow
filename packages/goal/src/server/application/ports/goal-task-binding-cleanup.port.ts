/**
 * Cross-module cleanup capability required by permanent Goal deletion.
 *
 * `task_plans.key_result_id` is a Restrict foreign key to `key_results`, so a
 * Goal whose KeyResults are physically deleted cannot be removed while any
 * TaskPlan (including Closed plans left behind by soft-delete) still points at
 * it. Goal owns only this narrow requirement; the Task-owned adapter clears
 * the binding inside the same deletion transaction before the cascade runs.
 */
export interface GoalTaskBindingCleanupPort {
  /** Nulls every TaskPlan goal/KR reference to this Goal; returns rows changed. */
  unbindTaskPlans(identityId: string, goalId: string): Promise<number>;
}
