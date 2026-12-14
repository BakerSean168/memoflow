/**
 * Create Goal Record Use Case
 *
 * Appends a measurement / contribution fact (GoalRecord).
 *
 * ADR-128: records are independent facts. Appending one never advances the
 * Goal aggregate version and never writes the Goal root, so a Web Goal edit
 * and an offline Desktop completion cannot conflict. KR currentValue is a
 * derived projection cache recomputed from the effective fact history.
 * Task contributions carry a deterministic ID, a completion-time binding
 * snapshot and a causal sourceVersion; a retraction marker with a newer or
 * equal version rejects a late apply.
 */

import type { IGoalRepository, IGoalRecordRepository } from '../../../domain';
import { GoalRecord } from '../../../domain';
import { KeyResultProgress } from '../../../domain';
import {
  GoalRecordAuthorship,
  KeyResultCalculationMethod,
  type GoalMutationReceipt,
  type GoalRecordSource,
} from '@memoflow/goal-contracts';
import type { Result } from '@memoflow/transport-contracts/result';
import { ok, error } from '@memoflow/transport-contracts/result';
import type { IdentityId } from '@memoflow/shared-primitives';
import type { KeyResultId } from '@memoflow/goal-contracts';
import { type GoalWriteTransactionRunner } from './goal-write-support';
import { createGoalMutationReceipt } from './goal-mutation-receipt';

export class CreateGoalRecordUseCase {
  constructor(
    private readonly goalRepository: IGoalRepository,
    private readonly goalRecordRepository: IGoalRecordRepository,
    private readonly transactionRunner: GoalWriteTransactionRunner,
  ) {}

  async execute(
    goalId: string,
    keyResultId: string,
    params: {
      value: number;
      note?: string;
    } & (
      | { expectedVersion: number; source?: never; authorship?: never; sourceVersion?: never }
      | {
          source: GoalRecordSource;
          authorship: GoalRecordAuthorship;
          sourceVersion: number;
          recordedAt: number;
          expectedVersion?: never;
        }
    ),
    identityId: string,
  ): Promise<Result<GoalMutationReceipt>> {
    return this.transactionRunner.run(async ({ goalRepository, goalRecordRepository }) => {
      const goal = await goalRepository.findByIdForIdentity(identityId, goalId, {
        includeChildren: true,
      });
      if (!goal) {
        return error('NOT_FOUND', `Goal not found: ${goalId}`);
      }

      const keyResult = goal.keyResults.find((kr) => kr.id === keyResultId);
      if (!keyResult) {
        return error('NOT_FOUND', `KeyResult not found: ${keyResultId} in goal ${goalId}`);
      }

      const authorship = params.authorship ?? GoalRecordAuthorship.Manual;
      try {
        GoalRecord.validateProvenance(
          authorship,
          params.source?.type ?? null,
          params.source?.id ?? null,
        );
      } catch (cause) {
        return error(
          'VALIDATION_ERROR',
          cause instanceof Error ? cause.message : 'Invalid Goal record provenance',
        );
      }

      let record: GoalRecord | null = null;

      if (params.source) {
        if (
          authorship === GoalRecordAuthorship.TaskAutomatic &&
          keyResult.progress.aggregationMethod !== KeyResultCalculationMethod.Sum
        ) {
          return error(
            'VALIDATION_ERROR',
            'Automatic Task contribution is supported only for Sum key results',
          );
        }

        // Causal gate: a retraction at this version or newer wins over a
        // late-arriving apply, whatever the sync order was.
        const retraction = await goalRecordRepository.findRetraction(
          identityId,
          params.source.type,
          params.source.id,
        );
        if (retraction && retraction.sourceVersion >= params.sourceVersion) {
          return ok(
            createGoalMutationReceipt(
              goal,
              { keyResultIds: [keyResult.id], recordIds: [] },
              { upserted: [], removedIds: [] },
            ),
          );
        }

        const existing = await goalRecordRepository.findBySource(
          identityId,
          params.source.type,
          params.source.id,
        );
        if (existing && !existing.isRetracted) {
          if (
            String(existing.keyResultId) !== keyResultId ||
            existing.value !== params.value ||
            existing.authorship !== authorship
          ) {
            return error(
              'VALIDATION_ERROR',
              'Goal contribution source is already bound to another value',
            );
          }
          existing.touchSourceVersion(params.sourceVersion);
          await goalRecordRepository.save(existing);
          record = existing;
        } else if (existing?.isRetracted) {
          if ((existing.sourceVersion ?? 0) >= params.sourceVersion) {
            return ok(
              createGoalMutationReceipt(
                goal,
                { keyResultIds: [keyResult.id], recordIds: [] },
                { upserted: [], removedIds: [] },
              ),
            );
          }
          existing.reactivate({
            goalId,
            keyResultId: keyResultId as KeyResultId,
            value: params.value,
            note: params.note,
            authorship,
            sourceVersion: params.sourceVersion,
            recordedAt: params.recordedAt,
          });
          await goalRecordRepository.save(existing);
          record = existing;
        }
      }

      if (!record) {
        record = GoalRecord.create({
          keyResultId: keyResultId as KeyResultId,
          identityId: identityId as IdentityId,
          goalId,
          value: params.value,
          note: params.note,
          source: params.source,
          authorship,
          sourceVersion: params.sourceVersion,
          recordedAt: params.source ? params.recordedAt : undefined,
        });
        await goalRecordRepository.save(record);
      }

      // Derived projection: recompute the KR cache from effective facts.
      const history = await goalRecordRepository.findByKeyResultId(identityId, keyResultId, {
        orderBy: 'asc',
      });
      const nextValue = KeyResultProgress.fromDTO(keyResult.progress).recalculateFromHistory(
        history.map((item) => item.value),
      ).currentValue;
      if (nextValue !== keyResult.progress.currentValue) {
        goal.updateKeyResultProgress(keyResultId, nextValue);
        await goalRecordRepository.updateKeyResultCurrentValueCache(
          identityId,
          keyResultId,
          nextValue,
        );
      }

      const recordDTO = record.toClientDTO(goalId, nextValue);
      return ok(
        createGoalMutationReceipt(
          goal,
          {
            keyResultIds: [keyResult.id],
            recordIds: [record.id],
          },
          { upserted: [recordDTO], removedIds: [] },
        ),
      );
    });
  }
}
