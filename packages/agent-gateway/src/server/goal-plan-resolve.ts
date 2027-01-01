import type { GatewayGoalPlan, GatewayGoalPlanSummary } from '../contracts/goal-plan';

/**
 * Owner facts resolved from the real owner reads before a plan writes: the
 * current version of the Goal the preview names, or a conflict when it moved.
 * Absent values leave the per-step owner checks as the authoritative gate.
 */
export interface ResolvedGoalPlanOwner {
  readonly ownerVersion?: number;
  readonly conflict?: 'CONFLICT';
  /** Verified existing Key Results (ref -> id) when the host can read them. */
  readonly existingKeyResults?: Readonly<Record<string, string>>;
}

export interface GoalPlanResolvePort {
  resolve(plan: GatewayGoalPlan, summary: GatewayGoalPlanSummary): Promise<ResolvedGoalPlanOwner>;
}
