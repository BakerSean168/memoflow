import { hasFiniteRecurrence } from '../../../domain/services/task-pause-window';
import { TaskPlanOutcome, TaskPlanStatus } from '@memoflow/task-contracts';
import type { TaskOccurrenceId } from '@memoflow/task-contracts';
import { planSettlementFacts } from '../../../domain/services/task-goal-settlement';
import { TaskPlanOutcomeEvaluator } from '../../../domain/services/task-plan-outcome-evaluator';
import type { TaskWriteRepositories } from './task-write-support';
import type { TimeContext } from '@memoflow/time';

const evaluator = new TaskPlanOutcomeEvaluator();

/**
 * Re-evaluate the finite Task plan inside the same write transaction as the
 * occurrence fact. Returns false when no Task plan persistence changed.
 */
export async function reevaluateTaskPlanOutcome(
  repositories: TaskWriteRepositories,
  identityId: string,
  planId: string,
  triggeringTaskOccurrenceId: TaskOccurrenceId,
  timeContext: TimeContext,
): Promise<boolean> {
  if (!repositories.planRepository) return false;
  const plan = await repositories.planRepository.findByIdForIdentity(identityId, planId);
  if (!plan || plan.outcome === TaskPlanOutcome.Abandoned) return false;

  const occurrences = await repositories.occurrenceRepository.findByPlanId(
    planId,
    identityId,
    'facts',
  );
  const pauses = hasFiniteRecurrence(plan.schedule)
    ? await repositories.planRepository.findPauseWindows(identityId, planId)
    : [];
  const next = evaluator.evaluate(plan, occurrences, timeContext, pauses);
  const needsLifecycleRepair =
    (next === TaskPlanOutcome.Open && plan.status === TaskPlanStatus.Closed) ||
    (next !== TaskPlanOutcome.Open && plan.status !== TaskPlanStatus.Closed);
  if (next === plan.outcome && !needsLifecycleRepair) return false;

  const settlement = planSettlementFacts(occurrences);
  plan.applyPlanOutcome(
    next as
      | typeof TaskPlanOutcome.Open
      | typeof TaskPlanOutcome.Succeeded
      | typeof TaskPlanOutcome.Failed,
    { triggeringTaskOccurrenceId, settlement },
  );
  await repositories.planRepository.saveOutcomeProjection(plan);
  return true;
}
