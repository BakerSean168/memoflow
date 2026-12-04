/** Immutable local-v2 terminal facts; validation belongs to the completion boundary. */
export interface RoutineLocalResolutionFact {
  readonly factId: string;
  readonly state: 'Satisfied' | 'Skipped' | 'Expired';
  readonly actedAt: number;
}

/** Order-independent winner for one validated business occurrence key. */
export function reduceRoutineLocalResolution(
  facts: readonly RoutineLocalResolutionFact[],
): RoutineLocalResolutionFact | null {
  const rank = { Satisfied: 0, Skipped: 1, Expired: 2 };
  let winner: RoutineLocalResolutionFact | null = null;
  for (const fact of facts) {
    if (!Number.isFinite(fact.actedAt) || !fact.factId) {
      throw new TypeError('Invalid Routine local resolution fact');
    }
    if (
      winner === null ||
      rank[fact.state] < rank[winner.state] ||
      (rank[fact.state] === rank[winner.state] &&
        (fact.actedAt < winner.actedAt ||
          (fact.actedAt === winner.actedAt && fact.factId < winner.factId)))
    )
      winner = fact;
  }
  return winner;
}
