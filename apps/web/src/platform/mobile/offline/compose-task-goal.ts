import type { IElectronDatabase } from '@memoflow/desktop-contracts';
import {
  createGoalTaskProgressPowerSyncHandler,
  retractTaskContributionPowerSync,
} from '@memoflow/goal/mobile';
import { createTaskPowerSyncGoalOutboxDispatcher } from '@memoflow/task/mobile';

export const retractTaskContribution: typeof retractTaskContributionPowerSync = (
  tx,
  identity,
  source,
) => retractTaskContributionPowerSync(tx, identity, source);

/** One foreground worker for startup, retry, reconnect and committed Task writes. */
export function composeTaskGoal(
  db: IElectronDatabase,
  getIdentityId: () => string,
  refresh: () => Promise<void>,
) {
  const handler = createGoalTaskProgressPowerSyncHandler(db);
  let delivered = false;
  let refreshPending = false;
  const dispatcher = createTaskPowerSyncGoalOutboxDispatcher(db, {
    async handle(event) {
      if (!event.identityId || event.identityId !== getIdentityId()) {
        throw new Error('Task contribution identity does not match the active database');
      }
      await handler.handle(event);
      delivered = true;
      refreshPending = true;
    },
  });
  let active = false;
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let tail = Promise.resolve();

  function drain(retracted = false) {
    // A deletion retracts inside the Task transaction, without an outbox event.
    refreshPending ||= retracted;
    if (!active || disposed) return tail;
    // Queue another claim even when a previous claim began before this write committed.
    tail = tail.then(async () => {
      if (!active || disposed || !getIdentityId()) return;
      clearTimeout(timer);
      try {
        // A successful settlement can unblock the next version in the same FIFO.
        do {
          delivered = false;
          await dispatcher.dispatchPending();
        } while (delivered && active && getIdentityId());
        if (refreshPending && active && getIdentityId()) {
          refreshPending = false;
          await refresh();
        }
      } catch (cause) {
        refreshPending = true;
        // The Task already committed. Leave durable claims to the production retry policy.
        console.warn('[mobile-task-offline] Task Goal dispatch cycle failed', cause);
      } finally {
        if (active && !disposed) timer = setTimeout(() => void drain(), 2_000);
      }
    });
    return tail;
  }

  return {
    drain,
    setForeground(value: boolean) {
      active = value && !disposed;
      clearTimeout(timer);
      return active ? drain() : tail;
    },
    async dispose() {
      disposed = true;
      active = false;
      clearTimeout(timer);
      await tail;
    },
  };
}
