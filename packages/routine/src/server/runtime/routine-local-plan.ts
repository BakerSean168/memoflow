import { computeDurableElapsedNextOccurrence } from '../domain/routine/durable-elapsed';

/** Read-only local plan calculation. It does not schedule or materialize work. */
export function computeRoutineLocalElapsedPlan(
  input: Parameters<typeof computeDurableElapsedNextOccurrence>[0],
) {
  return computeDurableElapsedNextOccurrence(input);
}
