import { shallowReactive } from 'vue';
import { ok } from '@memoflow/transport-contracts/result';
import type { IElectronDatabase } from '@memoflow/desktop-contracts';
import {
  createGoalModule,
  createGoalPowerSyncRepositories,
  createGoalPowerSyncDeletionTransactionRunner,
  createGoalRuntimeContribution,
  GoalWorkspaceQueryService,
} from '@memoflow/goal/mobile';
import { PowerSyncTaskBindingReadPort } from '@memoflow/task/mobile';
import type { UserTimeContextPort } from '@memoflow/time';
import { createOfflineGoalApiClient } from './offline-goal-client';

async function knowledgeUnavailable(): Promise<never> {
  throw new Error('Knowledge is unavailable offline');
}

export async function composeGoal(
  db: IElectronDatabase,
  userTimeContextPort: UserTimeContextPort,
  getIdentityId: () => string,
  requestSync: () => void,
) {
  const [{ createGoalClientService }, { PowerSyncGoalRelationCleanupCapability }] =
    await Promise.all([import('@memoflow/goal-client'), import('@memoflow/relation/mobile')]);
  const repositories = createGoalPowerSyncRepositories(db);
  const taskBindingReadPort = new PowerSyncTaskBindingReadPort(db, userTimeContextPort);
  const instance = createGoalModule({
    ...repositories,
    goalDeletionTransactionRunner: createGoalPowerSyncDeletionTransactionRunner(
      db,
      (tx) => new PowerSyncGoalRelationCleanupCapability(tx),
    ),
    taskBindingReadPort,
    userTimeContextPort,
    runtimeContributions: [createGoalRuntimeContribution()],
  });
  try {
    instance.start();
    const workspace = new GoalWorkspaceQueryService({
      ...repositories,
      taskContextReadPort: {
        getTaskGoalContextSummary: (identity, id) =>
          taskBindingReadPort.getTaskGoalContextSummary(identity, id),
        // Workspace includes its KR filter in the request. Task accepts only pagination here.
        listTasksByGoal: (identity, id, { limit, offset } = {}) =>
          taskBindingReadPort.listTasksByGoal(identity, id, { limit, offset }),
        listTasksByKeyResult: (identity, id, key, { limit, offset } = {}) =>
          taskBindingReadPort.listTasksByKeyResult(identity, id, key, { limit, offset }),
      },
      knowledgeRelationReadPort: { listEdgeRefsForGoal: knowledgeUnavailable },
      knowledgeContextReadPort: { resolveForWorkspace: knowledgeUnavailable },
    });
    const api = createOfflineGoalApiClient(instance.api, workspace, getIdentityId, requestSync);
    // The mobile detail view retains its Workspace result across Task mutations.
    // Keep only the latest detail query and update its reactive projection in place.
    let refreshDetail: (() => Promise<void>) | undefined;
    let generation = 0;
    const client = createGoalClientService({
      ...api,
      async getGoalWorkspace(id, input) {
        const request = ++generation;
        const result = await api.getGoalWorkspace(id, input);
        if (!result.ok || request !== generation) return result;
        const detail = shallowReactive(result.data);
        refreshDetail = async () => {
          const next = await api.getGoalWorkspace(id, input);
          if (next.ok && request === generation && getIdentityId())
            Object.assign(detail, next.data);
        };
        return ok(detail);
      },
    });
    return {
      client,
      api: instance.api,
      async refreshDetail() {
        await refreshDetail?.();
      },
      dispose() {
        generation++;
        refreshDetail = undefined;
        instance.dispose();
      },
    };
  } catch (cause) {
    instance.dispose();
    throw cause;
  }
}
