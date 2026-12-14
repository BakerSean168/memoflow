import type { Goal, IGoalRecordRepository, IGoalRepository } from '../../../domain';
import type { GoalNativeAiLease } from '@memoflow/goal-contracts';
import type {
  BusinessOperationReceipt,
  GoalRecordReceiptInput,
  GoalReliableOperationPort,
} from '@memoflow/reliable-messaging-contracts';

export interface GoalWriteRepositories {
  readonly goalRepository: IGoalRepository;
  readonly goalRecordRepository: IGoalRecordRepository;
}

export interface GoalWriteTransactionContext extends GoalWriteRepositories {
  /** Executes while holding the same DB transaction lock as the Goal create.
   * Absent in test/inline runners: a fenced AI create MUST fail closed. */
  readonly assertNativeAiLease?: (identityId: string, lease: GoalNativeAiLease) => Promise<boolean>;
  readonly recordGoalCompletionReceipt: (
    input: GoalRecordReceiptInput,
  ) => Promise<BusinessOperationReceipt>;
}

export interface GoalWriteTransactionRunner {
  run<T>(work: (context: GoalWriteTransactionContext) => Promise<T>): Promise<T>;
}

export function createInlineGoalWriteTransactionRunner(
  repositories: GoalWriteRepositories,
  receiptPort: GoalReliableOperationPort,
): GoalWriteTransactionRunner {
  return {
    run: (work) =>
      work({
        ...repositories,
        recordGoalCompletionReceipt: (input) => receiptPort.recordGoalCompletionReceipt(input),
      }),
  };
}

/** Both Goal and individual KR edits use the same transaction-bound fact snapshot.
 * Only changed methods need history, fetched in one ordered batch (Last is order-sensitive).
 */
export async function editKeyResultDefinitions(
  goal: Goal,
  identityId: string,
  records: IGoalRecordRepository,
  edits: readonly { id: string; changes: Parameters<Goal['updateKeyResult']>[1] }[],
): Promise<void> {
  const existing = new Map(goal.keyResults.map((kr) => [String(kr.id), kr]));
  const changed = new Set(
    edits
      .filter(
        ({ id, changes }) =>
          changes.aggregationMethod !== undefined &&
          changes.aggregationMethod !== existing.get(id)?.progress.aggregationMethod,
      )
      .map(({ id }) => id),
  );
  const history = changed.size
    ? await records.findByKeyResultIds(identityId, [...changed], { orderBy: 'asc' })
    : undefined;
  for (const { id, changes } of edits) {
    if (history && changed.has(id))
      goal.updateKeyResult(
        id,
        changes,
        (history.get(id) ?? []).map((record) => record.value),
      );
    else goal.updateKeyResult(id, changes);
  }
}
