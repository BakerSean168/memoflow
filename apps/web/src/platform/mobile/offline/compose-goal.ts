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
    // The mobile detail view retains its Workspace result across Task mutations
    // and remote PowerSync updates. Keep only the latest detail query and update
    // its reactive projection in place.
    const DETAIL_REFRESH_COALESCE_MS = 50;
    let refreshDetail: (() => Promise<void>) | undefined;
    let viewGeneration = 0;
    let refreshGeneration = 0;
    let disposed = false;
    let refreshTimer: ReturnType<typeof setTimeout> | undefined;
    let refreshInFlight: Promise<void> | undefined;
    let refreshQueued = false;

    const runRefreshDetail = async (): Promise<void> => {
      if (disposed || !refreshDetail || !getIdentityId()) return;
      await refreshDetail();
    };

    const flushScheduledRefresh = (): void => {
      refreshTimer = undefined;
      if (disposed || !refreshDetail || !getIdentityId()) {
        refreshQueued = false;
        return;
      }
      if (refreshInFlight) {
        refreshQueued = true;
        return;
      }
      refreshQueued = false;
      const task = runRefreshDetail()
        .catch((cause) => {
          console.warn('[mobile-task-offline] Goal detail refresh failed', cause);
        })
        .finally(() => {
          if (refreshInFlight === task) refreshInFlight = undefined;
          if (refreshQueued && !disposed && refreshDetail && getIdentityId()) {
            refreshQueued = false;
            scheduleDetailRefresh();
          }
        });
      refreshInFlight = task;
    };

    const scheduleDetailRefresh = (): void => {
      if (disposed || !refreshDetail || !getIdentityId()) return;
      if (refreshTimer !== undefined) return;
      refreshTimer = setTimeout(flushScheduledRefresh, DETAIL_REFRESH_COALESCE_MS);
    };

    const client = createGoalClientService({
      ...api,
      async getGoalWorkspace(id, input) {
        const view = ++viewGeneration;
        refreshDetail = undefined;
        const identity = getIdentityId();
        const result = await api.getGoalWorkspace(id, input);
        if (
          !result.ok ||
          disposed ||
          view !== viewGeneration ||
          !identity ||
          getIdentityId() !== identity
        ) {
          return result;
        }
        const detail = shallowReactive(result.data);
        refreshDetail = async () => {
          const activeIdentity = getIdentityId();
          if (disposed || view !== viewGeneration || !activeIdentity || activeIdentity !== identity)
            return;
          const seq = ++refreshGeneration;
          const next = await api.getGoalWorkspace(id, input);
          if (
            next.ok &&
            !disposed &&
            view === viewGeneration &&
            seq === refreshGeneration &&
            getIdentityId() === activeIdentity
          ) {
            Object.assign(detail, next.data);
          }
        };
        return ok(detail);
      },
    });
    return {
      client,
      api: instance.api,
      async refreshDetail() {
        await runRefreshDetail();
      },
      scheduleDetailRefresh,
      dispose() {
        disposed = true;
        refreshQueued = false;
        if (refreshTimer !== undefined) {
          clearTimeout(refreshTimer);
          refreshTimer = undefined;
        }
        viewGeneration++;
        refreshGeneration++;
        refreshDetail = undefined;
        instance.dispose();
      },
    };
  } catch (cause) {
    instance.dispose();
    throw cause;
  }
}
