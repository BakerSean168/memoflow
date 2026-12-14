import type { IElectronDatabase } from '@memoflow/desktop-contracts';
import { encodeIsoInstant, sqliteIsoInstantMsExpr } from '@memoflow/time';
import type {
  PendingTaskGoalOutboxEvent,
  TaskGoalOutboxDispatchStore,
} from '../../../application/outbox/task-goal-outbox-dispatcher';
import {
  normalizeClaimLimit,
  resolveTaskGoalOutboxDispatchStoreOptions,
  retryAvailableAt,
  type ResolvedTaskGoalOutboxDispatchStoreOptions,
  type TaskGoalOutboxDispatchStoreOptions,
} from '../../task-goal-outbox-dispatch-policy';

interface PowerSyncOutboxRow {
  id: string;
  payload: string;
  attempts: number;
  status: string;
}

/** Single-writer SQLite adapter. `available_at` doubles as the processing lease expiry. */
export class PowerSyncTaskGoalOutboxDispatchStore implements TaskGoalOutboxDispatchStore {
  private readonly options: ResolvedTaskGoalOutboxDispatchStoreOptions;

  constructor(
    private readonly db: IElectronDatabase,
    options: TaskGoalOutboxDispatchStoreOptions = {},
  ) {
    this.options = resolveTaskGoalOutboxDispatchStoreOptions(options);
  }

  async claimPending(limit: number): Promise<PendingTaskGoalOutboxEvent[]> {
    const claimLimit = normalizeClaimLimit(limit);
    if (claimLimit === 0) return [];

    const nowMs = this.options.now().getTime();
    const nowIso = encodeIsoInstant(nowMs);
    const leaseUntilIso = encodeIsoInstant(nowMs + this.options.processingLeaseMs);
    const availableExpr = sqliteIsoInstantMsExpr('available_at');

    return this.db.writeTransaction(async (tx) => {
      const candidates = await tx.getAll<PowerSyncOutboxRow>(
        `SELECT id, payload, attempts, status
           FROM task_goal_outbox AS candidate
          WHERE candidate.status IN ('PENDING', 'PROCESSING')
            AND ${sqliteIsoInstantMsExpr('candidate.available_at')} <= ?
            -- FIFO within one settlement source (see Prisma adapter).
            AND NOT EXISTS (
              SELECT 1
                FROM task_goal_outbox AS earlier
               WHERE earlier.settlement_key = candidate.settlement_key
                 AND earlier.status IN ('PENDING', 'PROCESSING', 'DEAD_LETTER')
                 AND (earlier.occurred_at_ms < candidate.occurred_at_ms
                      OR (earlier.occurred_at_ms = candidate.occurred_at_ms
                          AND earlier.id < candidate.id))
            )
          ORDER BY ${sqliteIsoInstantMsExpr('candidate.available_at')} ASC,
                   ${sqliteIsoInstantMsExpr('candidate.created_at')} ASC
          LIMIT ?`,
        [nowMs, claimLimit],
      );
      const claimed: PendingTaskGoalOutboxEvent[] = [];

      for (const candidate of candidates) {
        // Guard the original CAS inside the same serial write transaction.
        const matching = await tx.getOptional<{ id: string }>(
          `SELECT id FROM task_goal_outbox
            WHERE ${availableExpr} <= ?
              AND status IN ('PENDING', 'PROCESSING')
              AND id = ?`,
          [nowMs, candidate.id],
        );
        if (!matching) continue;

        await tx.execute(
          `UPDATE task_goal_outbox
              SET status = 'PROCESSING', updated_at = ?, available_at = ?
            WHERE ${availableExpr} <= ?
              AND status IN ('PENDING', 'PROCESSING')
              AND id = ?`,
          [nowIso, leaseUntilIso, nowMs, candidate.id],
        );

        claimed.push({
          eventId: candidate.id,
          payload: candidate.payload,
        });
      }

      return claimed;
    });
  }

  async markDelivered(eventId: string): Promise<void> {
    const nowIso = encodeIsoInstant(this.options.now());
    await this.db.writeTransaction(async (tx) => {
      await tx.execute(
        `UPDATE task_goal_outbox
            SET status = 'DELIVERED', dispatched_at = ?, last_error = NULL, updated_at = ?
          WHERE status = 'PROCESSING'
            AND id = ?`,
        [nowIso, nowIso, eventId],
      );
    });
  }

  async markRetry(eventId: string, error: string): Promise<void> {
    await this.db.writeTransaction(async (tx) => {
      const row = await tx.getOptional<PowerSyncOutboxRow>(
        `SELECT id, payload, attempts, status
           FROM task_goal_outbox
          WHERE id = ?`,
        [eventId],
      );
      if (!row || row.status !== 'PROCESSING') return;

      const now = this.options.now();
      const nextAttempts = row.attempts + 1;
      const deadLetter = nextAttempts >= this.options.maxAttempts;
      await tx.execute(
        `UPDATE task_goal_outbox
            SET status = ?, attempts = attempts + 1, last_error = ?,
                available_at = ?, updated_at = ?
          WHERE status = 'PROCESSING'
            AND attempts = ?
            AND id = ?`,
        [
          deadLetter ? 'DEAD_LETTER' : 'PENDING',
          error,
          encodeIsoInstant(deadLetter ? now : retryAvailableAt(now, row.attempts, this.options)),
          encodeIsoInstant(now),
          row.attempts,
          eventId,
        ],
      );
    });
  }

  async replayDeadLetter(eventId: string): Promise<boolean> {
    const nowIso = encodeIsoInstant(this.options.now());
    return this.db.writeTransaction(async (tx) => {
      const matching = await tx.getOptional<{ id: string }>(
        `SELECT id FROM task_goal_outbox WHERE status = 'DEAD_LETTER' AND id = ?`,
        [eventId],
      );
      if (!matching) return false;

      await tx.execute(
        `UPDATE task_goal_outbox
          SET status = 'PENDING', attempts = 0, available_at = ?,
              last_error = NULL, dispatched_at = NULL, updated_at = ?
        WHERE status = 'DEAD_LETTER'
          AND id = ?`,
        [nowIso, nowIso, eventId],
      );
      return true;
    });
  }
}
