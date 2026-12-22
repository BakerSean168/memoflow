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
    return { client: createGoalClientService(api), dispose: () => instance.dispose() };
  } catch (cause) {
    instance.dispose();
    throw cause;
  }
}
