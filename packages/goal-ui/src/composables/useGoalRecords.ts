import { useGoalUiHost } from '../goal-ui-host';
/**
 * useGoalRecords — Goal records and reviews composable
 */

import { useI18n } from 'vue-i18n';
import { useGoalStore } from '../stores/goal-store';

import type {
  CreateGoalRecordReq,
  CreateGoalReviewReq,
  UpdateGoalRecordReq,
} from '@memoflow/goal-contracts';
import { executeGoalOperation, createGoalErrorHandler } from './goalOperations';

export function useGoalRecords() {
  const goalHost = useGoalUiHost();
  const store = useGoalStore();
  const service = goalHost.useStrictInject(goalHost.GOAL_SERVICE_KEY, 'GoalService');
  const { t } = useI18n();
  const runtime = goalHost.useServerStateRuntime();
  const resolveIdentityScope = goalHost.useServerStateIdentityScope();
  function refreshHomeSummary(): void {
    void runtime.dispatcher
      .invalidate({
        target: 'goal-home',
        identityScope: resolveIdentityScope(),
        source: 'mutation',
      })
      .catch((cause) => console.warn('[goal-ui] goal-home invalidation failed', cause));
  }

  const opOpts = {
    t,
    setError: (msg: string | null) => store.setError(msg),
    onError: createGoalErrorHandler(t, (msg) => store.setError(msg), goalHost),
    host: goalHost,
  };

  // ── Records ──────────────────────────────────────────────────────────

  async function createRecord(goalId: string, req: Omit<CreateGoalRecordReq, 'expectedVersion'>) {
    const expectedVersion = store.getGoalById(goalId)?.version;
    if (expectedVersion === undefined) {
      store.setError(t('goal.error.loadFailed'));
      return null;
    }
    const { keyResultId, ...rest } = req;
    const data = await executeGoalOperation(
      () =>
        service.createGoalRecord(
          goalId,
          keyResultId,
          goalHost.sanitizeForIpc({ ...rest, expectedVersion }),
        ),
      { ...opOpts, fallbackKey: 'goal.error.createRecordFailed', scope: 'createRecord' },
    );
    if (data) {
      store.applyGoalMutationReceipt(data);
      refreshHomeSummary();
      return data.recordChanges?.upserted[0] ?? null;
    }
    return null;
  }

  async function createGoalRecord(
    goalId: string,
    keyResultId: string,
    data: Pick<CreateGoalRecordReq, 'value' | 'note'>,
  ) {
    return createRecord(goalId, {
      keyResultId: keyResultId as CreateGoalRecordReq['keyResultId'],
      ...data,
    });
  }

  async function getGoalRecordPreviewContext(goalId: string, keyResultId: string) {
    const data = await executeGoalOperation(
      () => service.getGoalRecordsByKeyResult(goalId, keyResultId, { limit: 1 }),
      { ...opOpts, fallbackKey: 'goal.error.loadFailed', scope: 'getGoalRecordPreviewContext' },
    );
    return data?.previewContext ?? null;
  }

  async function updateGoalRecord(
    goalId: string,
    keyResultId: string,
    recordId: string,
    request: Pick<UpdateGoalRecordReq, 'value' | 'note'>,
  ) {
    const expectedVersion = store.getGoalById(goalId)?.version;
    if (expectedVersion === undefined) {
      store.setError(t('goal.error.loadFailed'));
      return null;
    }
    const data = await executeGoalOperation(
      () =>
        service.updateGoalRecord(
          goalId,
          keyResultId,
          recordId,
          goalHost.sanitizeForIpc({ ...request, expectedVersion }),
        ),
      { ...opOpts, fallbackKey: 'goal.error.updateRecordFailed', scope: 'updateGoalRecord' },
    );
    if (!data) return null;
    store.applyGoalMutationReceipt(data);
    refreshHomeSummary();
    return data.recordChanges?.upserted.find((record) => String(record.id) === recordId) ?? null;
  }

  // ── Reviews ──────────────────────────────────────────────────────────

  async function createReview(goalId: string, req: Omit<CreateGoalReviewReq, 'expectedVersion'>) {
    const expectedVersion = store.getGoalById(goalId)?.version;
    if (expectedVersion === undefined) {
      store.setError(t('goal.error.loadFailed'));
      return null;
    }
    const data = await executeGoalOperation(
      () => service.createGoalReview(goalId, goalHost.sanitizeForIpc({ ...req, expectedVersion })),
      { ...opOpts, fallbackKey: 'goal.error.createReviewFailed', scope: 'createReview' },
    );
    if (data) {
      store.applyGoalMutationReceipt(data);
      refreshHomeSummary();
      return data.readModel.reviews.find(
        (review) => String(review.id) === String(data.affectedEntityIds.reviewIds[0]),
      );
    }
    return null;
  }

  return {
    getGoalRecordPreviewContext,
    updateGoalRecord,
    createRecord,
    createGoalRecord,
    createReview,
  };
}
