import type { IElectronDatabase, IElectronDatabaseTransaction } from '@memoflow/desktop-contracts';
import type {
  DesktopLocalNotificationPort,
  NotificationRequestedOutboxInput,
} from '@memoflow/notification-contracts';

const ledgerTables = {
  task: { plans: 'task_local_reminder_plans', cutovers: 'task_local_reminder_cutovers' },
  goal: { plans: 'goal_local_reminder_plans', cutovers: 'goal_local_reminder_cutovers' },
} as const;
type State = 'pending' | 'consumed' | 'superseded' | 'revoked' | 'closed';
interface PlanRow {
  id: string;
  plan_id: string;
  occurrence_key: string;
  due_at: number;
  state: State;
}
export interface DurableReminderIntent<T> {
  readonly key: string;
  readonly ownerId: string;
  readonly occurrenceKey: string;
  readonly sourceRevision: string;
  readonly dueAt: number;
  readonly payload: T;
}
export interface DesktopDurableReminderConfig<TTime, T> {
  readonly kind: keyof typeof ledgerTables;
  readonly identityId: string;
  readonly cutoverAt?: number;
  readonly cutoverId: string;
  readonly isActive: () => boolean | Promise<boolean>;
  readonly readSyncedCutover?: (tx: IElectronDatabaseTransaction) => Promise<number | null>;
  readonly consumption?: {
    readonly has: (tx: IElectronDatabaseTransaction, key: string) => Promise<boolean>;
    readonly write: (
      tx: IElectronDatabaseTransaction,
      intent: DurableReminderIntent<T>,
    ) => Promise<void>;
  };
  readonly notifications: DesktopLocalNotificationPort;
  readonly readTime: () => Promise<TTime>;
  readonly project: (
    tx: IElectronDatabaseTransaction,
    cutoverAt: number,
    time: TTime,
  ) => {
    listOwnerIds(): Promise<readonly string[]>;
    build(ownerId: string): Promise<readonly DurableReminderIntent<T>[]>;
  };
  readonly makeRequest: (
    intent: DurableReminderIntent<T>,
    tx: IElectronDatabaseTransaction,
  ) => NotificationRequestedOutboxInput | Promise<NotificationRequestedOutboxInput>;
  readonly notificationKey: (id: string) => string;
  readonly readOwnNotificationKey: (
    key: string,
  ) => { identityId: string; reminderId: string } | null;
  readonly subscribe: (wake: () => void) => () => void;
  readonly onWithdrawn?: (notificationId: string) => void | Promise<void>;
}

/** One durable local reminder ledger implementation. It does not own a timer or calculate Owner schedules. */
export function createDesktopDurableReminderParticipant<TTime, T>(
  db: IElectronDatabase,
  options: DesktopDurableReminderConfig<TTime, T>,
) {
  const { identityId, notifications, cutoverId } = options;
  if (
    !identityId.trim() ||
    (!options.readSyncedCutover && !Number.isSafeInteger(options.cutoverAt))
  ) {
    throw new TypeError('Local reminders require an owner and a valid cutover instant');
  }
  const tables = ledgerTables[options.kind];
  const updateState = (tx: IElectronDatabaseTransaction, id: string, state: State) =>
    tx.execute(`UPDATE ${tables.plans} SET state = ? WHERE identity_id = ? AND id = ?`, [
      state,
      identityId,
      id,
    ]);

  return {
    async sweep(at: number): Promise<number | null> {
      if (!(await options.isActive())) return null;
      const time = await options.readTime();
      const withdrawn: string[] = [];
      const nextDue = await db.writeTransaction(async (tx) => {
        const cutover = await tx.getOptional<{ cutover_at: number }>(
          `SELECT cutover_at FROM ${tables.cutovers} WHERE id = ? AND identity_id = ?`,
          [cutoverId, identityId],
        );
        const syncedCutoverAt = options.readSyncedCutover
          ? await options.readSyncedCutover(tx)
          : (options.cutoverAt ?? null);
        if (syncedCutoverAt === null) return null;
        if (cutover && cutover.cutover_at !== syncedCutoverAt && options.readSyncedCutover)
          return null; // Do not acquire a changed server boundary without explicit reconciliation.
        const cutoverAt = cutover?.cutover_at ?? syncedCutoverAt;
        if (!cutover) {
          await tx.execute(
            `INSERT INTO ${tables.cutovers} (id, identity_id, cutover_at) VALUES (?, ?, ?)`,
            [cutoverId, identityId, cutoverAt],
          );
        }
        if (at < cutoverAt) return cutoverAt;
        const projection = options.project(tx, cutoverAt, time);
        const desired = new Map<string, DurableReminderIntent<T>>();
        for (const ownerId of await projection.listOwnerIds()) {
          for (const intent of await projection.build(ownerId)) desired.set(intent.key, intent);
        }
        const previous = await tx.getAll<PlanRow>(
          `SELECT id, plan_id, occurrence_key, due_at, state FROM ${tables.plans} WHERE identity_id = ?`,
          [identityId],
        );
        const seen = new Map(previous.map((row) => [row.id, row]));
        for (const row of previous) {
          if (desired.has(row.id)) continue;
          if (row.state === 'pending') {
            await updateState(tx, row.id, 'revoked');
          } else if (row.state === 'consumed') {
            const cancelled = await notifications.revoke(
              {
                identityId,
                idempotencyKey: options.notificationKey(row.id),
                at,
              },
              { txClient: tx },
            );
            await updateState(tx, row.id, 'closed');
            if (cancelled) withdrawn.push(cancelled);
          }
        }

        let next: number | null = null;
        const dueByOccurrence = new Map<string, DurableReminderIntent<T>[]>();
        const syncedThrough = new Map<string, number>();
        for (const intent of desired.values()) {
          const row = seen.get(intent.key);
          const group = JSON.stringify([intent.ownerId, intent.occurrenceKey]);
          const hasTerminal =
            intent.dueAt <= at && (await options.consumption?.has(tx, intent.key));
          if (hasTerminal) {
            // A downloaded latest-consumed receipt is also proof that earlier
            // missed triggers in the same recovery group must not replay.
            syncedThrough.set(group, Math.max(syncedThrough.get(group) ?? -Infinity, intent.dueAt));
          }
          if (row && row.state !== 'pending' && row.state !== 'revoked') continue;
          const occurrenceKey = intent.occurrenceKey;
          if (!row) {
            await tx.execute(
              `INSERT INTO ${tables.plans}
                (id, identity_id, plan_id, occurrence_key, schedule_revision, due_at, state)
                VALUES (?, ?, ?, ?, ?, ?, 'pending')`,
              [
                intent.key,
                identityId,
                intent.ownerId,
                occurrenceKey,
                intent.sourceRevision,
                intent.dueAt,
              ],
            );
          } else if (row.state === 'revoked') {
            if (intent.dueAt <= at) continue;
            await updateState(tx, intent.key, 'pending');
          }
          if (intent.dueAt <= at) {
            if (hasTerminal) {
              await updateState(tx, intent.key, 'closed');
              continue;
            }
            const due = dueByOccurrence.get(group) ?? [];
            due.push(intent);
            dueByOccurrence.set(group, due);
          } else {
            next = next === null ? intent.dueAt : Math.min(next, intent.dueAt);
          }
        }
        for (const [group, batch] of dueByOccurrence) {
          const through = syncedThrough.get(group) ?? -Infinity;
          for (const intent of batch.filter(({ dueAt }) => dueAt <= through)) {
            await updateState(tx, intent.key, 'superseded');
          }
          const pending = batch.filter(({ dueAt }) => dueAt > through);
          pending.sort((a, b) => b.dueAt - a.dueAt || a.key.localeCompare(b.key));
          const [latest, ...missed] = pending;
          if (!latest) continue;
          await notifications.enqueueNotificationRequested(await options.makeRequest(latest, tx), {
            txClient: tx,
          });
          await options.consumption?.write(tx, latest);
          await updateState(tx, latest.key, 'consumed');
          for (const intent of missed) await updateState(tx, intent.key, 'superseded');
        }
        return next;
      });
      for (const id of withdrawn) await options.onWithdrawn?.(id);
      return nextDue;
    },

    subscribe: options.subscribe,

    async allowsNotification(owner: string, idempotencyKey: string): Promise<boolean> {
      const key = options.readOwnNotificationKey(idempotencyKey);
      if (!key) return true;
      if (owner !== identityId || key.identityId !== owner || !(await options.isActive()))
        return false;
      const row = await db.getOptional<PlanRow>(
        `SELECT id, plan_id, occurrence_key, due_at, state FROM ${tables.plans} WHERE id = ? AND identity_id = ?`,
        [key.reminderId, owner],
      );
      if (row?.state !== 'consumed') return false;
      if (options.readSyncedCutover) {
        const cutover = await options.readSyncedCutover(db);
        if (cutover === null || row.due_at < cutover) return false;
      }
      const projection = options.project(db, row.due_at, await options.readTime());
      return (await projection.build(row.plan_id)).some((intent) => intent.key === row.id);
    },
  };
}
