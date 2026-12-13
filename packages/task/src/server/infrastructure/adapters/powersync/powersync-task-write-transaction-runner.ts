import type { IElectronDatabase, IElectronDatabaseTransaction } from '@memoflow/desktop-contracts';
import type { IEventBus } from '@memoflow/patterns';
import type {
  TaskWriteRepositories,
  TaskWriteTransactionRunner,
} from '../../../application/use-cases/commands/task-write-support';
import {
  BufferedTaskWriteEventBus,
  committedTaskWriteEventBus,
} from '../task-write-buffered-event-bus';
import { PowerSyncTaskOccurrenceRepository } from './task-occurrence-powersync.repository';
import { PowerSyncTaskPlanRepository } from './task-plan-powersync.repository';
import { prepareTaskGoalRecords, type TaskGoalRetraction } from '../../task-goal-outbox';

export class PowerSyncTaskWriteTransactionRunner implements TaskWriteTransactionRunner {
  constructor(
    private readonly db: IElectronDatabase,
    private readonly eventPublisher: IEventBus = committedTaskWriteEventBus,
    private readonly retract?: TaskGoalRetraction<IElectronDatabaseTransaction>,
  ) {}

  async run<T>(work: (repositories: TaskWriteRepositories) => Promise<T>): Promise<T> {
    const bufferedEventBus = new BufferedTaskWriteEventBus();

    let postCommitEvents: import('@memoflow/shared-primitives').IDomainEvent[] = [];
    const result = await this.db.writeTransaction(async (tx: IElectronDatabaseTransaction) => {
      const result = await work({
        planRepository: new PowerSyncTaskPlanRepository(tx, bufferedEventBus),
        occurrenceRepository: new PowerSyncTaskOccurrenceRepository(tx, bufferedEventBus),
      });
      const events = bufferedEventBus.drain();
      // Goal settlement and post-commit domain events are independent paths
      // (audit 08): every event is published after commit.
      for (const record of await prepareTaskGoalRecords(events, tx, this.retract)) {
        await tx.execute(
          `INSERT OR IGNORE INTO task_goal_outbox (id, identity_id, task_occurrence_id, task_plan_id, goal_id, key_result_id, settlement_key, occurred_at_ms, payload, status, attempts, available_at, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', 0, ?, ?, ?)`,
          [
            record.eventId,
            record.identityId,
            record.taskOccurrenceId,
            record.taskPlanId,
            record.goalId,
            record.keyResultId,
            record.settlementKey,
            record.occurredAtMs,
            record.payload,
            record.occurredAt.toISOString(),
            record.occurredAt.toISOString(),
            record.occurredAt.toISOString(),
          ],
        );
      }
      postCommitEvents = events;
      return result;
    });

    await bufferedEventBus.flushEvents(this.eventPublisher, postCommitEvents);
    return result;
  }
}
