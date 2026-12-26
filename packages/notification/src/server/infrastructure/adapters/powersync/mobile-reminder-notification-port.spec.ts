import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IElectronDatabase, IElectronDatabaseQueryResult } from '@memoflow/desktop-contracts';
import {
  NotificationCategory,
  NotificationChannelType,
  NotificationRequestedSchema,
  NotificationType,
  type NotificationRequestedOutboxInput,
  type NotificationRequestedWriterPort,
} from '@memoflow/notification-contracts';
import { buildIdempotencyKeyString } from '@memoflow/reliable-messaging-contracts';
import { OUTBOX_MESSAGES_INDEX_DDLS, OUTBOX_MESSAGES_TABLE_DDL } from '../../../../powersync-ddl';
import { NotificationRequestedPowerSyncWriterAdapter } from './notification-requested-writer.powersync.adapter';
import { createMobileReminderNotificationPort } from './mobile-reminder-notification-port';

function wrapSqlite(sqlite: Database.Database): IElectronDatabase {
  const wrapper: IElectronDatabase = {
    async execute(sql: string, parameters?: unknown[]): Promise<IElectronDatabaseQueryResult> {
      const info = sqlite.prepare(sql).run(...(parameters ?? []));
      return { rowsAffected: info.changes };
    },
    async getAll<T>(sql: string, parameters?: unknown[]): Promise<T[]> {
      return sqlite.prepare(sql).all(...(parameters ?? [])) as T[];
    },
    async getOptional<T>(sql: string, parameters?: unknown[]): Promise<T | null> {
      return (sqlite.prepare(sql).get(...(parameters ?? [])) as T) ?? null;
    },
    async get<T>(sql: string, parameters?: unknown[]): Promise<T> {
      const row = sqlite.prepare(sql).get(...(parameters ?? []));
      if (!row) throw new Error(`Query returned no rows: ${sql}`);
      return row as T;
    },
    async writeTransaction<T>(callback: (tx: unknown) => Promise<T>): Promise<T> {
      sqlite.exec('BEGIN');
      try {
        const result = await callback(wrapper);
        sqlite.exec('COMMIT');
        return result;
      } catch (err) {
        sqlite.exec('ROLLBACK');
        throw err;
      }
    },
  };
  return wrapper;
}

function initSharedTables(sqlite: Database.Database): void {
  sqlite.exec(OUTBOX_MESSAGES_TABLE_DDL);
  for (const ddl of OUTBOX_MESSAGES_INDEX_DDLS) sqlite.exec(ddl);
  sqlite.exec(`
    CREATE TABLE notifications (
      id TEXT PRIMARY KEY,
      identity_id TEXT NOT NULL,
      idempotency_key TEXT NOT NULL,
      correlation_id TEXT,
      causation_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      deleted_at TEXT
    );
    CREATE TABLE notification_dispatch_outbox (
      id TEXT PRIMARY KEY,
      identity_id TEXT NOT NULL,
      notification_id TEXT NOT NULL,
      status TEXT NOT NULL,
      owner_token TEXT,
      claim_id TEXT,
      lease_expires_at TEXT,
      finished_at TEXT,
      updated_at TEXT NOT NULL
    );
  `);
}

function initLocalTables(sqlite: Database.Database): void {
  sqlite.exec(`
    CREATE TABLE routine_local_notification_requested_outbox (
      id TEXT PRIMARY KEY,
      aggregate_type TEXT NOT NULL DEFAULT 'shared',
      aggregate_id TEXT NOT NULL DEFAULT 'shared',
      message_type TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      status TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      owner_token TEXT,
      claim_id TEXT,
      fencing_token INTEGER NOT NULL DEFAULT 0,
      lease_expires_at TEXT,
      last_heartbeat_at TEXT,
      last_error TEXT,
      next_retry_at TEXT,
      identity_id TEXT,
      idempotency_key TEXT UNIQUE,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      correlation_id TEXT NOT NULL DEFAULT '',
      causation_id TEXT,
      schema_version INTEGER NOT NULL DEFAULT 1,
      dispatched_at TEXT
    );
    CREATE TABLE routine_local_notifications (
      id TEXT PRIMARY KEY,
      identity_id TEXT NOT NULL,
      idempotency_key TEXT NOT NULL,
      correlation_id TEXT,
      causation_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      deleted_at TEXT
    );
    CREATE TABLE routine_local_notification_dispatch_outbox (
      id TEXT PRIMARY KEY,
      identity_id TEXT NOT NULL,
      notification_id TEXT NOT NULL,
      status TEXT NOT NULL,
      owner_token TEXT,
      claim_id TEXT,
      lease_expires_at TEXT,
      finished_at TEXT,
      updated_at TEXT NOT NULL
    );
  `);
}

function buildInput(
  identityId: string,
  source: string,
  occurrenceKey: string,
  operationId = `op:${randomUUID()}`,
): NotificationRequestedOutboxInput {
  return {
    operationId,
    envelope: NotificationRequestedSchema.parse({
      identityId,
      source,
      occurrenceKey,
      idempotencyKey: buildIdempotencyKeyString({ identityId, source, occurrenceKey }),
      workflowKey: source === 'task' ? 'task.reminder' : 'routine.intervention',
      content: {
        title: 'Reminder',
        content: 'Time to act',
        type: NotificationType.Reminder,
        category: NotificationCategory.Reminder,
      },
      suggestedChannels: [NotificationChannelType.InApp, NotificationChannelType.Push],
    }),
  };
}

describe('createMobileReminderNotificationPort', () => {
  let sqlite: Database.Database;
  let db: IElectronDatabase;
  const owner = 'IdentityId_550e8400-e29b-41d4-a716-446655440001';
  const otherOwner = 'IdentityId_550e8400-e29b-41d4-a716-446655440002';
  const nowMs = Date.parse('2026-12-26T09:00:00.000Z');
  const nowIso = new Date(nowMs).toISOString();

  beforeEach(() => {
    sqlite = new Database(':memory:');
    db = wrapSqlite(sqlite);
  });

  it('reuses requestedWriter and deduplicates repeated enqueue by operationId and idempotencyKey', async () => {
    initSharedTables(sqlite);
    const underlying = new NotificationRequestedPowerSyncWriterAdapter(db, 'shared');
    const enqueueSpy = vi.spyOn(underlying, 'enqueueNotificationRequested');
    const port = createMobileReminderNotificationPort(db, {
      scope: 'shared',
      requestedWriter: underlying,
    });

    const first = buildInput(owner, 'task', 'TaskReminder_1', 'op-1');
    const sameOp = buildInput(owner, 'task', 'TaskReminder_1', 'op-1');
    const newOpSameKey = buildInput(owner, 'task', 'TaskReminder_1', 'op-2');

    const r1 = await port.enqueueNotificationRequested(first);
    const r2 = await port.enqueueNotificationRequested(sameOp);
    const r3 = await port.enqueueNotificationRequested(newOpSameKey);

    expect(enqueueSpy).toHaveBeenCalledTimes(1);
    expect(r2.operationId).toBe(r1.operationId);
    expect(r3.operationId).toBe(r1.operationId);
    expect(r3.idempotencyKey).toBe(first.envelope.idempotencyKey);
    expect(sqlite.prepare('SELECT COUNT(*) AS count FROM outbox_messages').get()).toEqual({
      count: 1,
    });
  });

  it('does not re-enqueue when a live or soft-deleted Notification Fact already exists', async () => {
    initSharedTables(sqlite);
    const enqueue = vi.fn<NotificationRequestedWriterPort['enqueueNotificationRequested']>();
    const port = createMobileReminderNotificationPort(db, {
      scope: 'shared',
      requestedWriter: { enqueueNotificationRequested: enqueue },
    });

    const liveInput = buildInput(owner, 'routine', 'oc-live');
    const deletedInput = buildInput(owner, 'routine', 'oc-deleted');
    sqlite
      .prepare(
        `INSERT INTO notifications (id, identity_id, idempotency_key, created_at, updated_at, deleted_at)
         VALUES (?, ?, ?, ?, ?, NULL), (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        'fact-live',
        owner,
        liveInput.envelope.idempotencyKey,
        nowIso,
        nowIso,
        'fact-deleted',
        owner,
        deletedInput.envelope.idempotencyKey,
        nowIso,
        nowIso,
        nowIso,
      );

    const liveReceipt = await port.enqueueNotificationRequested(liveInput);
    const deletedReceipt = await port.enqueueNotificationRequested(deletedInput);

    expect(enqueue).not.toHaveBeenCalled();
    expect(liveReceipt.status).toBe('succeeded');
    expect(deletedReceipt.status).toBe('cancelled');
    expect(sqlite.prepare('SELECT COUNT(*) AS count FROM outbox_messages').get()).toEqual({
      count: 0,
    });
  });

  it('does not resurrect a cancelled/invalidated request on replay', async () => {
    initSharedTables(sqlite);
    const underlying = new NotificationRequestedPowerSyncWriterAdapter(db, 'shared');
    const port = createMobileReminderNotificationPort(db, {
      scope: 'shared',
      requestedWriter: underlying,
    });
    const input = buildInput(owner, 'task', 'TaskReminder_revoked', 'op-revoked');

    await port.enqueueNotificationRequested(input);
    await db.writeTransaction(async (tx) => {
      await port.revoke(
        { identityId: owner, idempotencyKey: input.envelope.idempotencyKey, at: nowMs },
        { txClient: tx },
      );
    });

    const replay = await port.enqueueNotificationRequested(
      buildInput(owner, 'task', 'TaskReminder_revoked', 'op-revoked-retry'),
    );
    expect(replay.status).toBe('cancelled');
    expect(replay.operationId).toBe('op-revoked');
    expect(sqlite.prepare('SELECT id, status FROM outbox_messages').all()).toEqual([
      { id: 'op-revoked', status: 'cancelled' },
    ]);
  });

  it('rolls back enqueue together with caller consumption failure in one SQLite transaction', async () => {
    initSharedTables(sqlite);
    const port = createMobileReminderNotificationPort(db, { scope: 'shared' });
    const input = buildInput(owner, 'task', 'TaskReminder_tx', 'op-tx');

    await expect(
      db.writeTransaction(async (tx) => {
        await port.enqueueNotificationRequested(input, { txClient: tx });
        throw new Error('consumption write failed');
      }),
    ).rejects.toThrow('consumption write failed');

    expect(sqlite.prepare('SELECT COUNT(*) AS count FROM outbox_messages').get()).toEqual({
      count: 0,
    });
  });

  it('revokes pending/running/retryable requests, dispatches, Facts, and v1 snooze variants without touching siblings', async () => {
    initSharedTables(sqlite);
    const port = createMobileReminderNotificationPort(db, { scope: 'shared' });

    const baseTask = buildInput(owner, 'task', 'TaskReminder_1', 'op-task-1');
    const wildcardTrap = buildInput(owner, 'task', 'TaskReminderX1', 'op-task-x1');
    const siblingTask = buildInput(owner, 'task', 'TaskReminder_10', 'op-task-10');
    const baseRoutine = buildInput(owner, 'routine', 'oc-1', 'op-routine-1');
    const snoozedRoutine = buildInput(owner, 'routine', 'oc-1:snooze:12345', 'op-routine-snooze');
    const otherOwnerTask = buildInput(otherOwner, 'task', 'TaskReminder_1', 'op-other-task');

    for (const row of [
      baseTask,
      wildcardTrap,
      siblingTask,
      baseRoutine,
      snoozedRoutine,
      otherOwnerTask,
    ]) {
      await port.enqueueNotificationRequested(row);
    }

    // Put base routine into running with a lease, snoozed into retryable.
    sqlite
      .prepare(
        `UPDATE outbox_messages SET status = 'running', owner_token = 'w1', claim_id = 'c1', lease_expires_at = ? WHERE id = ?`,
      )
      .run(nowIso, baseRoutine.operationId);
    sqlite
      .prepare(`UPDATE outbox_messages SET status = 'retryable' WHERE id = ?`)
      .run(snoozedRoutine.operationId);

    sqlite
      .prepare(
        `INSERT INTO notifications (id, identity_id, idempotency_key, created_at, updated_at, deleted_at)
         VALUES (?, ?, ?, ?, ?, NULL), (?, ?, ?, ?, ?, NULL), (?, ?, ?, ?, ?, NULL)`,
      )
      .run(
        'fact-task-1',
        owner,
        baseTask.envelope.idempotencyKey,
        nowIso,
        nowIso,
        'fact-routine-snooze',
        owner,
        snoozedRoutine.envelope.idempotencyKey,
        nowIso,
        nowIso,
        'fact-task-x1',
        owner,
        wildcardTrap.envelope.idempotencyKey,
        nowIso,
        nowIso,
      );
    sqlite
      .prepare(
        `INSERT INTO notification_dispatch_outbox (id, identity_id, notification_id, status, owner_token, claim_id, lease_expires_at, finished_at, updated_at)
         VALUES ('d-task-1', ?, 'fact-task-1', 'pending', NULL, NULL, NULL, NULL, ?),
                ('d-routine-snooze', ?, 'fact-routine-snooze', 'running', 'w1', 'c1', ?, NULL, ?),
                ('d-task-x1', ?, 'fact-task-x1', 'pending', NULL, NULL, NULL, NULL, ?)`,
      )
      .run(owner, nowIso, owner, nowIso, nowIso, owner, nowIso);

    await db.writeTransaction(async (tx) => {
      expect(
        await port.revoke(
          { identityId: owner, idempotencyKey: baseTask.envelope.idempotencyKey, at: nowMs },
          { txClient: tx },
        ),
      ).toBe('fact-task-1');
      expect(
        await port.revoke(
          { identityId: owner, idempotencyKey: baseRoutine.envelope.idempotencyKey, at: nowMs },
          { txClient: tx },
        ),
      ).toBe('fact-routine-snooze');
    });

    const outboxStatuses = Object.fromEntries(
      (
        sqlite.prepare('SELECT id, status FROM outbox_messages').all() as Array<{
          id: string;
          status: string;
        }>
      ).map((r) => [r.id, r.status]),
    );
    expect(outboxStatuses).toEqual({
      'op-task-1': 'cancelled',
      'op-task-x1': 'pending',
      'op-task-10': 'pending',
      'op-routine-1': 'cancelled',
      'op-routine-snooze': 'cancelled',
      'op-other-task': 'pending',
    });
    expect(
      sqlite
        .prepare('SELECT owner_token, claim_id, lease_expires_at FROM outbox_messages WHERE id = ?')
        .get(baseRoutine.operationId),
    ).toEqual({ owner_token: null, claim_id: null, lease_expires_at: null });

    const dispatchStatuses = Object.fromEntries(
      (
        sqlite.prepare('SELECT id, status FROM notification_dispatch_outbox').all() as Array<{
          id: string;
          status: string;
        }>
      ).map((r) => [r.id, r.status]),
    );
    expect(dispatchStatuses).toEqual({
      'd-task-1': 'cancelled',
      'd-routine-snooze': 'cancelled',
      'd-task-x1': 'pending',
    });

    const deletedFacts = Object.fromEntries(
      (
        sqlite.prepare('SELECT id, deleted_at FROM notifications').all() as Array<{
          id: string;
          deleted_at: string | null;
        }>
      ).map((r) => [r.id, r.deleted_at !== null]),
    );
    expect(deletedFacts).toEqual({
      'fact-task-1': true,
      'fact-routine-snooze': true,
      'fact-task-x1': false,
    });
  });

  it('rejects cross-identity collisions on an existing operationId', async () => {
    initSharedTables(sqlite);
    const port = createMobileReminderNotificationPort(db, { scope: 'shared' });
    await port.enqueueNotificationRequested(buildInput(owner, 'task', 'TaskReminder_1', 'op-dup'));

    await expect(
      port.enqueueNotificationRequested(buildInput(otherOwner, 'task', 'TaskReminder_1', 'op-dup')),
    ).rejects.toThrow(/ownership mismatch/i);
  });

  it('supports routine-local storage scope consistently and rejects wrong sources', async () => {
    initLocalTables(sqlite);
    const port = createMobileReminderNotificationPort(db, { scope: 'routine-local' });
    await expect(
      port.enqueueNotificationRequested(buildInput(owner, 'task', 'TaskReminder_1', 'op-bad')),
    ).rejects.toThrow(/routine-local source/i);

    const localInput = buildInput(owner, 'routine-local', 'oc-local', 'op-local');
    await port.enqueueNotificationRequested(localInput);
    await db.writeTransaction(async (tx) => {
      await port.revoke(
        { identityId: owner, idempotencyKey: localInput.envelope.idempotencyKey, at: nowMs },
        { txClient: tx },
      );
    });
    expect(
      sqlite.prepare('SELECT id, status FROM routine_local_notification_requested_outbox').all(),
    ).toEqual([{ id: 'op-local', status: 'cancelled' }]);
  });

  it('handles revoke safely on a fresh shared database before outbox_messages exists', async () => {
    const port = createMobileReminderNotificationPort(db, { scope: 'shared' });
    const result = await db.writeTransaction((tx) =>
      port.revoke(
        {
          identityId: owner,
          idempotencyKey: buildIdempotencyKeyString({
            identityId: owner,
            source: 'task',
            occurrenceKey: 'TaskReminder_none',
          }),
          at: nowMs,
        },
        { txClient: tx },
      ),
    );
    expect(result).toBeNull();
  });
});
