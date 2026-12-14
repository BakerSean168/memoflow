import type { GoalRecordSourceTypeValue } from '@memoflow/goal-contracts';
import type { Result } from '@memoflow/transport-contracts/result';
import { ok } from '@memoflow/transport-contracts/result';
import type { IGoalRecordRepository, IGoalRepository } from '../../../domain';
import { GoalRecord, KeyResultProgress } from '../../../domain';
import { type GoalWriteTransactionRunner } from './goal-write-support';

/**
 * Retracts a Task contribution (ADR-128).
 *
 * Always writes the causal retraction marker first, even when the
 * contribution record has not arrived yet, so a late apply with an older
 * sourceVersion is rejected instead of leaving a ghost contribution. The
 * record itself is tombstoned, never hard-deleted, and the Goal aggregate
 * version is not advanced.
 */
export class RemoveTaskGoalContributionUseCase {
  constructor(
    goalRepository: IGoalRepository,
    goalRecordRepository: IGoalRecordRepository,
    private readonly transactionRunner: GoalWriteTransactionRunner,
  ) {}

  async execute(
    identityId: string,
    sourceType: GoalRecordSourceTypeValue,
    sourceId: string,
    sourceVersion: number,
  ): Promise<Result<{ removed: boolean }>> {
    return this.transactionRunner.run(({ goalRepository, goalRecordRepository }) =>
      RemoveTaskGoalContributionUseCase.inTransaction(
        goalRepository,
        goalRecordRepository,
        identityId,
        sourceType,
        sourceId,
        sourceVersion,
      ),
    );
  }

  /** May join a Task-owned deletion transaction without opening a nested write. */
  static async inTransaction(
    goalRepository: IGoalRepository,
    goalRecordRepository: IGoalRecordRepository,
    identityId: string,
    sourceType: GoalRecordSourceTypeValue,
    sourceId: string,
    sourceVersion: number,
  ): Promise<Result<{ removed: boolean }>> {
    const now = Date.now();
    await goalRecordRepository.saveRetraction({
      id: GoalRecord.retractionId(identityId, sourceType, sourceId),
      identityId,
      sourceType,
      sourceId,
      sourceVersion,
      retractedAt: now,
    });

    const record = await goalRecordRepository.findBySource(identityId, sourceType, sourceId);
    if (!record || record.isRetracted) {
      return ok({ removed: false });
    }
    if (!record.retract(sourceVersion, now)) {
      // Stale retraction: a newer completion already superseded it.
      return ok({ removed: false });
    }
    await goalRecordRepository.save(record);

    const goal = await goalRepository.findByKeyResultIdForIdentity(
      identityId,
      String(record.keyResultId),
    );
    const keyResult = goal?.getKeyResult(String(record.keyResultId));
    if (goal && keyResult) {
      const records = await goalRecordRepository.findByKeyResultId(
        identityId,
        String(record.keyResultId),
        { orderBy: 'asc' },
      );
      const nextValue = KeyResultProgress.fromDTO(keyResult.progress).recalculateFromHistory(
        records.map((item) => item.value),
      ).currentValue;
      if (nextValue !== keyResult.progress.currentValue) {
        await goalRecordRepository.updateKeyResultCurrentValueCache(
          identityId,
          String(record.keyResultId),
          nextValue,
        );
      }
    }

    return ok({ removed: true });
  }
}
