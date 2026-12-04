import { describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import type {
  IElectronDatabase,
  IElectronDatabaseQueryResult,
  IElectronDatabaseTransaction,
} from '@memoflow/desktop-contracts';
import { NotificationChannelType } from '@memoflow/notification-contracts';
import { buildIdempotencyKeyString } from '@memoflow/reliable-messaging-contracts';
import { asHm, createTimeContext, requireTimeZoneId } from '@memoflow/time';
// Cross-module acceptance seam: Routine's public durable envelope, no production dependency.
// eslint-disable-next-line @nx/enforce-module-boundaries
import { buildRoutineNotificationRequestedOutboxInput } from '@memoflow/routine/schedule-execution/routine';
import { createNotificationDurableRuntime } from '../../../runtime/notification.runtime';
import { NotificationRequestedPowerSyncWriterAdapter } from '../notification-requested-writer.powersync.adapter';
import { PowerSyncNotificationReliableAdapter } from '../power-sync-notification-reliable.adapter';
import { PowerSyncNotificationRepository } from '../notification-powersync.repository';
import { PowerSyncNotificationPreferenceRepository } from '../notification-preference-powersync.repository';
import {
  createDefaultElectronDesktopTransport,
  createNotificationPowerSyncModule,
} from '../../../powersync';
import { CreateNotificationUseCase } from '../../../../application/use-cases/commands/create-notification.use-case';
import { NotificationMetricsService } from '../../../../domain/services/notification-metrics-service';
import { Notification } from '../../../../domain/aggregates/notification';
import { NotificationPreference } from '../../../../domain/aggregates/notification-preference';
import { QuietHours } from '../../../../domain/value-objects/quiet-hours';
import { RealDesktopChannelDeliverer } from '../../deliverers/real-channel-deliverers';

import { OUTBOX_MESSAGES_TABLE_DDL } from '../../../../../powersync-ddl';
import { createDesktopNotificationSyncIntake } from '../desktop-notification-sync-intake';

const TEST_TIME_CONTEXT = createTimeContext({
  timeZone: 'UTC',
  weekStartsOn: 1,
});
const TEST_USER_TIME_CONTEXT_PORT = {
  getUserTimeContext: vi.fn().mockResolvedValue(TEST_TIME_CONTEXT),
};

function initializeSchema(sqlite: Database.Database): void {
  sqlite.exec(`
    CREATE TABLE notifications (
      id TEXT PRIMARY KEY,
      identity_id TEXT NOT NULL,
      workflow_key TEXT NOT NULL,
      topic TEXT NOT NULL,
      idempotency_key TEXT NOT NULL,
      title TEXT NOT NULL,
      content TEXT NOT NULL,
      type TEXT NOT NULL,
      category TEXT NOT NULL,
      importance TEXT,
      urgency TEXT,
      is_read INTEGER DEFAULT 0,
      read_at TEXT,
      related_entity_type TEXT,
      related_entity_id TEXT,
      navigation_intent TEXT,
      correlation_id TEXT,
      causation_id TEXT,
      metadata TEXT,
      actions TEXT,
      expires_at TEXT,
      version INTEGER DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      deleted_at TEXT,
      archived_at TEXT,
      UNIQUE(identity_id, idempotency_key)
    );
    CREATE TABLE notification_preferences (
      id TEXT PRIMARY KEY,
      identity_id TEXT NOT NULL UNIQUE,
      global_channels TEXT NOT NULL DEFAULT '{}',
      workflow_overrides TEXT NOT NULL DEFAULT '{}',
      quiet_hours TEXT,
      version INTEGER DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      deleted_at TEXT
    );
    CREATE TABLE notification_delivery_decisions (
      id TEXT PRIMARY KEY,
      identity_id TEXT NOT NULL,
      notification_id TEXT NOT NULL,
      channel TEXT NOT NULL,
      outcome TEXT NOT NULL,
      reason TEXT NOT NULL,
      preference_source TEXT,
      retry_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(notification_id, channel)
    );
    CREATE TABLE notification_dispatch_outbox (
      id TEXT PRIMARY KEY,
      identity_id TEXT NOT NULL,
      notification_id TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'notification',
      occurrence_key TEXT NOT NULL,
      channel TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      idempotency_key TEXT UNIQUE NOT NULL,
      status TEXT NOT NULL,
      attempt INTEGER NOT NULL DEFAULT 0,
      owner_token TEXT,
      claim_id TEXT,
      fencing_token INTEGER NOT NULL DEFAULT 0,
      lease_expires_at TEXT,
      last_heartbeat_at TEXT,
      heartbeat_interval_ms INTEGER,
      last_error TEXT,
      next_retry_at TEXT,
      dead_letter_at TEXT,
      correlation_id TEXT,
      causation_id TEXT,
      attempts_history_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      finished_at TEXT
    );
    CREATE TABLE desktop_delivery_acks (
      id TEXT PRIMARY KEY,
      idempotency_key TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL,
      ack_id TEXT,
      payload_json TEXT,
      error TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
  `);
}

function wrap(sqlite: Database.Database): IElectronDatabase {
  const db: IElectronDatabase = {
    async execute(sql: string, parameters: unknown[] = []): Promise<IElectronDatabaseQueryResult> {
      const info = sqlite.prepare(sql).run(...parameters);
      return { rowsAffected: info.changes };
    },
    async getAll<T>(sql: string, parameters: unknown[] = []): Promise<T[]> {
      return sqlite.prepare(sql).all(...parameters) as T[];
    },
    async getOptional<T>(sql: string, parameters: unknown[] = []): Promise<T | null> {
      return (sqlite.prepare(sql).get(...parameters) as T | undefined) ?? null;
    },
    async get<T>(sql: string, parameters: unknown[] = []): Promise<T> {
      const row = sqlite.prepare(sql).get(...parameters) as T | undefined;
      if (!row) throw new Error(`Query returned no rows: ${sql}`);
      return row;
    },
    async writeTransaction<T>(callback: (tx: IElectronDatabaseTransaction) => Promise<T>) {
      sqlite.exec('BEGIN');
      try {
        const result = await callback(db as IElectronDatabaseTransaction);
        sqlite.exec('COMMIT');
        return result;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
  };
  return db;
}

function createTestDb(): { db: IElectronDatabase; sqlite: Database.Database } {
  const sqlite = new Database(':memory:');
  initializeSchema(sqlite);
  return { db: wrap(sqlite), sqlite };
}

function addDesktopSyncTables(sqlite: Database.Database): void {
  for (const table of [
    'notifications',
    'notification_delivery_decisions',
    'notification_dispatch_outbox',
    'desktop_delivery_acks',
  ]) {
    const row = sqlite.prepare('SELECT sql FROM sqlite_master WHERE name = ?').get(table) as {
      sql: string;
    };
    sqlite.exec(row.sql.replace(table, `routine_local_${table}`));
  }
  sqlite.exec(
    OUTBOX_MESSAGES_TABLE_DDL.replace(
      'outbox_messages',
      'routine_local_notification_requested_outbox',
    ),
  );
  sqlite.exec(`
    ALTER TABLE notifications ADD COLUMN desktop_historic INTEGER NOT NULL DEFAULT 0;
    CREATE TABLE notification_desktop_cutovers (
      id TEXT PRIMARY KEY, protocol_version INTEGER, watermark INTEGER, mode TEXT,
      goal_reminders_local INTEGER DEFAULT 0, goal_reminder_cutover_at TEXT,
      goal_reminder_resume_watermark INTEGER
    );
    CREATE TABLE notification_sync_events (
      id TEXT PRIMARY KEY, identity_id TEXT, request_id TEXT, kind TEXT, event_json TEXT,
      stream_position INTEGER, legacy_fact_key TEXT
    );
    CREATE TABLE notification_desktop_sync_receipts (
      id TEXT PRIMARY KEY, identity_id TEXT, request_id TEXT, state TEXT
    );
  `);
}

function fact(identityId: string, key: string): Notification {
  return Notification.create({
    identityId: identityId as never,
    workflowKey: 'system.general',
    topic: 'system.general',
    idempotencyKey: key,
    title: 'Fact',
    content: 'Content',
    type: 'Info',
    category: 'System',
  });
}

describe('PowerSync Notification delivery execution', () => {
  it('isolates routine-local facts and rejects shared dispatch sources before writing', async () => {
    const { db, sqlite } = createTestDb();
    try {
      for (const [shared, local] of [
        ['notifications', 'routine_local_notifications'],
        ['notification_delivery_decisions', 'routine_local_notification_delivery_decisions'],
        ['notification_dispatch_outbox', 'routine_local_notification_dispatch_outbox'],
      ]) {
        const row = sqlite.prepare('SELECT sql FROM sqlite_master WHERE name = ?').get(shared) as {
          sql: string;
        };
        sqlite.exec(row.sql.replace(shared, local));
      }
      const local = new PowerSyncNotificationRepository(db, undefined, 'routine-local');
      const notification = fact('scope-user', 'local-fact');
      await expect(
        local.save(notification, [
          {
            operationId: randomUUID(),
            identityId: 'scope-user',
            source: 'notification',
            occurrenceKey: 'local',
            channel: NotificationChannelType.InApp,
            payloadJson: '{}',
            idempotencyKey: 'invalid-source',
          },
        ]),
      ).rejects.toThrow('routine-local dispatch');
      expect(sqlite.prepare('SELECT * FROM routine_local_notifications').all()).toHaveLength(0);
      await local.save(notification);
      await new PowerSyncNotificationRepository(db).save(fact('scope-user', 'shared-fact'));
      expect(sqlite.prepare('SELECT * FROM notifications').all()).toHaveLength(1);
      expect(sqlite.prepare('SELECT * FROM routine_local_notifications').all()).toHaveLength(1);
      await new PowerSyncNotificationRepository(db, undefined, 'desktop-local').save(notification);
      expect(sqlite.prepare('SELECT * FROM routine_local_notifications').all()).toHaveLength(1);
    } finally {
      sqlite.close();
    }
  });

  it('materializes only desktop requests, transactionally retries and never revives cancelled or expired events', async () => {
    const { db, sqlite } = createTestDb();
    const { db: webDb, sqlite: web } = createTestDb();
    try {
      addDesktopSyncTables(sqlite);
      const identityId = 'desktop-sync-user';
      const push = (
        requestId: string,
        kind: 'requested' | 'cancelled',
        audience = 'both',
        expiresAt?: number,
        position = 3,
        lane: 'system' | 'goal-reminder' = 'system',
      ) => {
        const source = lane;
        const common = {
          protocolVersion: 1,
          requestId,
          identityId,
          kind,
          createdAt: '2026-01-01T00:00:00Z',
        };
        const event =
          kind === 'cancelled'
            ? common
            : {
                ...common,
                businessKey: 'business-key',
                sourceRevision: 'rev-1',
                audience,
                envelope: {
                  identityId,
                  source,
                  occurrenceKey: requestId,
                  idempotencyKey: buildIdempotencyKeyString({
                    identityId,
                    source,
                    occurrenceKey: requestId,
                  }),
                  workflowKey: lane === 'goal-reminder' ? 'goal.reminder' : 'system.general',
                  content: { title: 'synced', content: 'only inside this lane' },
                  expiresAt,
                },
              };
        sqlite
          .prepare('INSERT INTO notification_sync_events VALUES (?, ?, ?, ?, ?, ?, ?)')
          .run(
            `${requestId}:${kind}`,
            identityId,
            requestId,
            kind,
            JSON.stringify(event),
            position,
            kind === 'requested' && 'envelope' in event ? event.envelope?.idempotencyKey : null,
          );
        return event;
      };

      const renderer = vi.fn().mockResolvedValue(true);
      const makeRuntime = () =>
        createNotificationDurableRuntime({
          notificationRepository: new PowerSyncNotificationRepository(
            db,
            undefined,
            'desktop-local',
          ),
          preferenceRepository: new PowerSyncNotificationPreferenceRepository(db),
          reliableAdapter: new PowerSyncNotificationReliableAdapter(db, undefined, 'desktop-local'),
          desktopSyncIntake: createDesktopNotificationSyncIntake(db, { identityId }),
          closureChecker: async () => false,
          userTimeContextPort: TEST_USER_TIME_CONTEXT_PORT,
          channelCapabilities: [
            { channelType: 'InApp', status: 'available' },
            { channelType: 'Desktop', status: 'available' },
          ],
          transport: createDefaultElectronDesktopTransport({
            db,
            renderer,
            scope: 'desktop-local',
          }),
        });
      const keep = push('keep', 'requested');
      const historic = push('old-history', 'requested', 'both', undefined, 2);
      await makeRuntime().tick();
      expect(sqlite.prepare('SELECT * FROM routine_local_notifications').all()).toHaveLength(0);
      sqlite
        .prepare(
          "INSERT INTO notification_desktop_cutovers (id, protocol_version, watermark, mode) VALUES (?, 1, 2, 'desktop-local')",
        )
        .run(identityId);
      sqlite.exec(
        "UPDATE notification_desktop_cutovers SET goal_reminders_local = 1, goal_reminder_cutover_at = '2026-01-01T00:00:00Z'",
      );
      push('legacy-goal-during-cutover', 'requested', 'both', undefined, 4, 'goal-reminder');
      push('web-only', 'requested', 'web');
      push('before-request', 'cancelled');
      push('before-request', 'requested');
      push('expired', 'requested', 'both', Date.parse('2026-01-02'));
      push('cancel-after', 'requested');

      if (!('envelope' in keep) || !keep.envelope) throw new Error('bad fixture');
      const webRepository = new PowerSyncNotificationRepository(webDb);
      const webPreferences = new PowerSyncNotificationPreferenceRepository(webDb);
      const webRuntime = createNotificationDurableRuntime({
        notificationRepository: webRepository,
        preferenceRepository: webPreferences,
        reliableAdapter: new PowerSyncNotificationReliableAdapter(webDb),
        userTimeContextPort: TEST_USER_TIME_CONTEXT_PORT,
        channelCapabilities: [{ channelType: 'InApp', status: 'available' }],
      });
      const webUseCase = new CreateNotificationUseCase(
        webRepository,
        webPreferences,
        async () => false,
        TEST_USER_TIME_CONTEXT_PORT,
      );
      const webFact = await webUseCase.execute({
        ...keep.envelope.content,
        identityId,
        idempotencyKey: keep.envelope.idempotencyKey,
        workflowKey: keep.envelope.workflowKey,
        channels: [NotificationChannelType.InApp],
      });
      expect(webFact.ok).toBe(true);
      await webRuntime.tick();

      // Simulate a crash/failure after durable enqueue but before recording consumption.
      const intake = createDesktopNotificationSyncIntake(db, { identityId });
      sqlite.exec(`
        CREATE TRIGGER abort_desktop_receipt BEFORE INSERT ON notification_desktop_sync_receipts
          WHEN NEW.state = 'queued' BEGIN SELECT RAISE(ABORT, 'simulated crash'); END;
      `);
      await expect(intake.reconcile()).rejects.toThrow('simulated crash');
      expect(
        sqlite.prepare('SELECT * FROM routine_local_notification_requested_outbox').all(),
      ).toHaveLength(0);
      sqlite.exec('DROP TRIGGER abort_desktop_receipt');

      await makeRuntime().tick(); // restart catches up and writes Facts but not yet their dispatches
      expect(sqlite.prepare('SELECT * FROM routine_local_notifications').all()).toHaveLength(2);
      expect(renderer).not.toHaveBeenCalled();
      push('cancel-after', 'cancelled');
      await makeRuntime().tick();
      await makeRuntime().tick(); // replay after restart
      expect(renderer).toHaveBeenCalledTimes(1);
      expect(
        sqlite.prepare('SELECT * FROM routine_local_notifications WHERE deleted_at IS NULL').all(),
      ).toHaveLength(1);
      expect(
        sqlite.prepare('SELECT * FROM routine_local_desktop_delivery_acks').all(),
      ).toHaveLength(1);
      expect(sqlite.prepare('SELECT * FROM notifications').all()).toHaveLength(0);
      expect(sqlite.prepare('SELECT * FROM notification_dispatch_outbox').all()).toHaveLength(0);
      expect(web.prepare('SELECT * FROM notifications').all()).toHaveLength(1);
      expect(web.prepare('SELECT channel, status FROM notification_dispatch_outbox').all()).toEqual(
        [{ channel: 'InApp', status: 'succeeded' }],
      );
      const active = sqlite
        .prepare('SELECT metadata FROM routine_local_notifications WHERE deleted_at IS NULL')
        .get() as { metadata: string };
      const sharedRepository = new PowerSyncNotificationRepository(db);
      const localRepository = new PowerSyncNotificationRepository(db, undefined, 'desktop-local');
      if (!('envelope' in historic) || !historic.envelope) throw new Error('bad fixture');
      const oldFact = fact(identityId, historic.envelope.idempotencyKey);
      const duplicate = fact(identityId, keep.envelope.idempotencyKey);
      const newWebOnly = fact(identityId, 'new-web-only');
      await sharedRepository.saveMany([oldFact, duplicate, newWebOnly]);
      sqlite
        .prepare('UPDATE notifications SET desktop_historic = 1 WHERE id IN (?, ?)')
        .run(oldFact.toServerDTO().id, duplicate.toServerDTO().id);
      const history = await localRepository.findReadonlyHistory(identityId);
      expect(history.map((record) => record.toServerDTO())).toMatchObject([
        { id: oldFact.toServerDTO().id, actions: null, isRead: true },
      ]);
      expect(
        await localRepository.findByIdForIdentity(identityId, String(oldFact.toServerDTO().id)),
      ).toBeNull();

      const retired = (requestId: string) =>
        sqlite
          .prepare('SELECT state FROM notification_desktop_sync_receipts WHERE request_id = ?')
          .get(requestId);
      expect(retired('legacy-goal-during-cutover')).toEqual({ state: 'legacy-history' });
      sqlite.exec(
        'UPDATE notification_desktop_cutovers SET goal_reminders_local = 0, goal_reminder_resume_watermark = 5',
      );
      push('legacy-goal-in-rollback-gap', 'requested', 'both', undefined, 5, 'goal-reminder');
      await intake.reconcile();
      expect(retired('legacy-goal-in-rollback-gap')).toEqual({ state: 'legacy-history' });

      // Rollback before a queued Fact's actual delivery suppresses the stale effect.
      push('before-rollback', 'requested');
      await makeRuntime().tick();
      expect(
        (
          await intake.inspect(
            identityId,
            buildIdempotencyKeyString({
              identityId,
              source: 'notification-desktop-sync',
              occurrenceKey: 'before-rollback',
            }),
          )
        ).allowed,
      ).toBe(true);
      sqlite
        .prepare("UPDATE notification_desktop_cutovers SET mode = 'legacy' WHERE id = ?")
        .run(identityId);
      await makeRuntime().tick();
      expect(renderer).toHaveBeenCalledTimes(1);
      expect(await localRepository.findReadonlyHistory(identityId)).toEqual([]);
      expect(JSON.parse(active.metadata).data).toMatchObject({
        scope: 'desktop-local',
        requestId: 'keep',
        source: 'system',
        businessKey: 'business-key',
      });
    } finally {
      sqlite.close();
      web.close();
    }
  });

  it('persists, claims and completes an outbox receipt with lease fencing', async () => {
    const { db, sqlite } = createTestDb();
    try {
      const adapter = new PowerSyncNotificationReliableAdapter(db);
      const notificationId = randomUUID();
      const occurrenceKey = `occ:${notificationId}`;
      const idempotencyKey = buildIdempotencyKeyString({
        identityId: 'user-123',
        source: 'notification',
        occurrenceKey,
      });
      const receipt = await adapter.dispatchOutbox(
        {
          operationId: randomUUID(),
          identityId: 'user-123',
          source: 'notification',
          occurrenceKey,
          channel: NotificationChannelType.Desktop,
          payloadJson: JSON.stringify({ notificationId }),
          idempotencyKey,
        },
        { notificationId },
      );
      expect(receipt.status).toBe('pending');

      const [claim] = await adapter.claimOutboxDispatch({
        ownerToken: 'worker-1',
        leaseDurationMs: 10_000,
        limit: 1,
      });
      expect(claim.claimed).toBe(true);
      expect(claim.lease?.fencingToken).toBe(1);

      const completed = await adapter.recordDeliveryReceipt(
        {
          ...claim.receipt,
          status: 'succeeded',
          lease: null,
          finishedAt: new Date().toISOString(),
        },
        { ownerToken: 'worker-1', fencingToken: claim.lease!.fencingToken },
      );
      expect(completed.status).toBe('succeeded');
      expect(await adapter.queryReceipts('user-123')).toHaveLength(1);
    } finally {
      sqlite.close();
    }
  });

  it('executes Desktop delivery from decision/outbox truth and records the transport ack', async () => {
    const { db, sqlite } = createTestDb();
    try {
      const transportDeliver = vi.fn().mockResolvedValue({
        ackId: 'ack-test-123',
        status: 'delivered',
        timestamp: Date.now(),
      });
      const moduleInstance = createNotificationPowerSyncModule(db, {
        userTimeContextPort: TEST_USER_TIME_CONTEXT_PORT,
        transport: { deliver: transportDeliver },
      });
      const useCase = new CreateNotificationUseCase(
        moduleInstance.notificationRepository,
        moduleInstance.preferenceRepository,
        async () => false,
        TEST_USER_TIME_CONTEXT_PORT,
      );

      const result = await useCase.execute({
        identityId: 'user-456',
        workflowKey: 'system.general',
        title: 'Desktop Alert',
        content: 'Important message',
        channels: [NotificationChannelType.Desktop],
      });
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error('expected ok');
      expect(result.data).not.toHaveProperty('notificationChannels');

      const decision = await db.get<{ outcome: string; channel: string }>(
        'SELECT outcome, channel FROM notification_delivery_decisions WHERE notification_id = ?',
        [result.data.id],
      );
      expect(decision).toEqual({ outcome: 'enqueued', channel: 'Desktop' });

      await moduleInstance.durableRuntime.tick();
      expect(transportDeliver).toHaveBeenCalledTimes(1);
      const outbox = await db.get<{ status: string }>(
        'SELECT status FROM notification_dispatch_outbox WHERE notification_id = ?',
        [result.data.id],
      );
      expect(outbox.status).toBe('succeeded');
      expect(
        await db.getOptional('SELECT name FROM sqlite_master WHERE type = ? AND name = ?', [
          'table',
          'notification_channels',
        ]),
      ).toBeNull();
      moduleInstance.dispose();
    } finally {
      sqlite.close();
    }
  });

  it('validates native Desktop acknowledgement without mutating a channel entity', async () => {
    const transportDeliver = vi.fn().mockResolvedValue({
      ackId: 'ack-999',
      status: 'delivered',
      timestamp: 123456789,
    });
    const deliverer = new RealDesktopChannelDeliverer({
      deliver: transportDeliver,
    });
    const notification = fact('user-1', 'desktop-ack');
    const idempotencyKey = buildIdempotencyKeyString({
      source: 'notification',
      occurrenceKey: 'occ-1',
      identityId: 'user-1',
    });

    await expect(
      deliverer.deliver(
        notification,
        { channelType: 'Desktop', recipient: 'user-1' },
        { deliveryId: 'delivery-1', idempotencyKey, identityId: 'user-1' },
      ),
    ).resolves.toBeUndefined();
    expect(transportDeliver).toHaveBeenCalledTimes(1);
    expect(notification.toServerDTO()).not.toHaveProperty('notificationChannels');
  });

  it.each(['desktop', 'cloud'] as const)(
    'materializes three Routine occurrences on %s without duplicate Facts or unhosted deliveries',
    async (host) => {
      const { db, sqlite } = createTestDb();
      try {
        const repository = new PowerSyncNotificationRepository(db);
        const writer = new NotificationRequestedPowerSyncWriterAdapter(db);
        const renderer = vi.fn().mockResolvedValue(true);
        const runtime = createNotificationDurableRuntime({
          notificationRepository: repository,
          preferenceRepository: new PowerSyncNotificationPreferenceRepository(db),
          reliableAdapter: new PowerSyncNotificationReliableAdapter(db),
          closureChecker: async () => false,
          userTimeContextPort: TEST_USER_TIME_CONTEXT_PORT,
          channelCapabilities:
            host === 'desktop'
              ? [
                  { channelType: 'InApp', status: 'available' },
                  { channelType: 'Desktop', status: 'available' },
                ]
              : [{ channelType: 'InApp', status: 'available' }],
          transport:
            host === 'desktop'
              ? createDefaultElectronDesktopTransport({ db, renderer })
              : undefined,
        });
        for (let cycle = 1; cycle <= 3; cycle++) {
          const input = buildRoutineNotificationRequestedOutboxInput({
            identityId: 'routine-user',
            routineId: 'minute-routine',
            occurrenceKey: `satisfied-cycle-${cycle}`,
            scheduledFor: cycle * 60_000,
            sourceRevision: 1,
            title: 'Routine',
            content: 'Due',
          });
          await writer.enqueueNotificationRequested(input);
          await runtime.tick(); // NotificationRequested -> Fact + delivery decisions
          await runtime.tick(); // dispatch -> ACK + receipt
          await writer.enqueueNotificationRequested(input); // crash/replay of canonical occurrence
          await runtime.tick();
        }
        expect(await db.getAll('SELECT id FROM notifications')).toHaveLength(3);
        const receipts = await new PowerSyncNotificationReliableAdapter(db).queryReceipts(
          'routine-user',
        );
        expect(receipts).toHaveLength(host === 'desktop' ? 6 : 3);
        expect(receipts.every((receipt) => receipt.status === 'succeeded')).toBe(true);
        expect(renderer).toHaveBeenCalledTimes(host === 'desktop' ? 3 : 0);
        const decisions = await db.getAll<{ outcome: string }>(
          "SELECT outcome FROM notification_delivery_decisions WHERE channel = 'Desktop'",
        );
        expect(decisions.map((row) => row.outcome)).toEqual(
          Array(3).fill(host === 'desktop' ? 'enqueued' : 'unsupported'),
        );
        runtime.stop();
      } finally {
        sqlite.close();
      }
    },
  );

  it('retries a failed renderer then reuses the persisted ACK after transport restart', async () => {
    const { db, sqlite } = createTestDb();
    try {
      const renderer = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
      const transport = createDefaultElectronDesktopTransport({
        db,
        renderer,
      }) as {
        deliver: (dto: unknown, context: unknown) => Promise<{ ackId: string; status: string }>;
      };
      const context = { idempotencyKey: 'retry-after-failure' };
      await expect(transport.deliver({}, context)).resolves.toMatchObject({
        status: 'failed',
      });
      const success = await transport.deliver({}, context);
      expect(success.status).toBe('delivered');
      const restarted = createDefaultElectronDesktopTransport({
        db,
        renderer,
      }) as typeof transport;
      await expect(restarted.deliver({}, context)).resolves.toMatchObject({
        ackId: success.ackId,
        status: 'delivered',
      });
      expect(renderer).toHaveBeenCalledTimes(2);
    } finally {
      sqlite.close();
    }
  });

  it('persists device suppression as skipped, never delivered, and does not retry after restart', async () => {
    const { db, sqlite } = createTestDb();
    try {
      const renderer = vi.fn().mockResolvedValue({ status: 'suppressed', reason: 'device-dnd' });
      const transport = createDefaultElectronDesktopTransport({ db, renderer });
      const instance = createNotificationPowerSyncModule(db, {
        userTimeContextPort: TEST_USER_TIME_CONTEXT_PORT,
        transport,
        metricsService: new NotificationMetricsService(),
      });
      const useCase = new CreateNotificationUseCase(
        instance.notificationRepository,
        instance.preferenceRepository,
        async () => false,
        TEST_USER_TIME_CONTEXT_PORT,
      );
      const result = await useCase.execute({
        identityId: 'suppressed-user',
        workflowKey: 'routine.intervention',
        title: 'Due',
        content: '',
        channels: ['Desktop'],
      });
      expect(result.ok).toBe(true);
      await instance.durableRuntime.tick();
      const [receipt] = await new PowerSyncNotificationReliableAdapter(db).queryReceipts(
        'suppressed-user',
      );
      expect(receipt.status).toBe('skipped');
      expect(instance.durableRuntime.getMetrics()).toMatchObject({
        deliveredTotal: 0,
      });
      const restarted = createDefaultElectronDesktopTransport({
        db,
        renderer,
      }) as {
        deliver: (dto: unknown, context: unknown) => Promise<{ status: string; error?: string }>;
      };
      await expect(
        restarted.deliver({}, { idempotencyKey: receipt.idempotencyKey }),
      ).resolves.toMatchObject({ status: 'suppressed', error: 'device-dnd' });
      await instance.durableRuntime.tick();
      expect(renderer).toHaveBeenCalledTimes(1);
      instance.dispose();
    } finally {
      sqlite.close();
    }
  });

  it('coalesces concurrent deliveries and persists only confirmed presentation', async () => {
    const { db, sqlite } = createTestDb();
    try {
      let complete!: (shown: boolean) => void;
      const renderer = vi.fn(
        () =>
          new Promise<boolean>((resolve) => {
            complete = resolve;
          }),
      );
      const transport = createDefaultElectronDesktopTransport({
        db,
        renderer,
      }) as {
        deliver: (dto: unknown, context: unknown) => Promise<{ ackId: string; status: string }>;
        getAck: (key: string) => Promise<{ status: string } | null>;
      };
      const context = { idempotencyKey: 'concurrent-desktop' };
      const first = transport.deliver({}, context);
      const second = transport.deliver({}, context);
      await vi.waitFor(() => expect(renderer).toHaveBeenCalled());
      expect(await transport.getAck(context.idempotencyKey)).toMatchObject({
        status: 'delivering',
      });
      complete(true);
      const acks = await Promise.all([first, second]);
      expect(acks[0]).toEqual(acks[1]);
      expect(renderer).toHaveBeenCalledTimes(1);
    } finally {
      sqlite.close();
    }
  });

  it('keeps renderer delivery idempotent through the durable ack store', async () => {
    const { db, sqlite } = createTestDb();
    try {
      const renderer = vi.fn().mockReturnValue(true);
      const transport = createDefaultElectronDesktopTransport({
        db,
        renderer,
      }) as {
        deliver: (dto: unknown, context: unknown) => Promise<{ ackId: string; status: string }>;
      };
      const context = {
        deliveryId: 'delivery-renderer-1',
        identityId: 'user-renderer-1',
        idempotencyKey: 'notification:user-renderer-1:desktop-1',
      };
      const first = await transport.deliver({ title: 'Hello', content: 'World' }, context);
      const replay = await transport.deliver({ title: 'Hello', content: 'World' }, context);
      expect(first.status).toBe('delivered');
      expect(replay).toMatchObject({ status: 'delivered', ackId: first.ackId });
      expect(renderer).toHaveBeenCalledTimes(1);
    } finally {
      sqlite.close();
    }
  });

  it('fail-closes when the custom desktop renderer is unavailable', async () => {
    const transport = createDefaultElectronDesktopTransport() as {
      deliver: (
        dto: unknown,
        context?: unknown,
      ) => Promise<{ ackId: string; status: string; error?: string }>;
    };
    const result = await transport.deliver({
      title: 'Unavailable',
      content: 'Body',
    });
    expect(result.status).toBe('failed');
    expect(result.error).toBe('Desktop notification renderer is unavailable');
    expect(result.ackId).toBeDefined();
  });

  it('preserves Product-Time QuietHours in PowerSync while system guards stay outside preferences', async () => {
    const { db, sqlite } = createTestDb();
    try {
      const repository = new PowerSyncNotificationPreferenceRepository(db);
      const preference = NotificationPreference.create({
        identityId: 'user-policy-pref' as never,
      });
      preference.setGlobalChannel(NotificationChannelType.InApp, true);
      preference.setQuietHours(
        QuietHours.create({
          enabled: true,
          timeZone: requireTimeZoneId('Asia/Tokyo'),
          weeklyWindows: [
            {
              daysOfWeek: [0, 1, 2, 3, 4, 5, 6],
              start: asHm('22:00'),
              end: asHm('08:00'),
            },
          ],
        }),
      );

      await repository.save(preference);
      const loaded = await repository.findByIdentityId('user-policy-pref');
      expect(loaded?.quietHours?.toDTO()).toEqual(preference.quietHours?.toDTO());
      expect(loaded?.toServerDTO()).not.toHaveProperty('rateLimit');
    } finally {
      sqlite.close();
    }
  });

  it('PowerSync schema exposes decision/outbox truth and no NotificationChannel table', async () => {
    const { PowerSyncAppSchema } = (await import('@memoflow/powersync-schema')) as unknown as {
      PowerSyncAppSchema: Record<string, any>;
    };
    const tables = (PowerSyncAppSchema.props ??
      PowerSyncAppSchema.tables ??
      PowerSyncAppSchema) as Record<string, any>;
    expect(tables.notification_channels).toBeUndefined();
    expect(tables.notification_delivery_decisions).toBeDefined();
    expect(tables.notification_dispatch_outbox).toBeDefined();
  });

  it('rolls back the Fact when an outbox write fails inside the same transaction', async () => {
    const { db, sqlite } = createTestDb();
    try {
      const repo = new PowerSyncNotificationRepository(db);
      const notification = fact('user-rb', 'rollback-test');
      await expect(
        repo.save(notification, [
          {
            operationId: 'op-rb-1',
            identityId: 'user-rb',
            source: 'notification',
            occurrenceKey: 'notif-rb:InApp',
            channel: NotificationChannelType.InApp,
            payloadJson: 'not-json',
            idempotencyKey: 'invalid-key',
          },
        ]),
      ).rejects.toThrow();
      expect(
        await db.getOptional('SELECT id FROM notifications WHERE id = ?', [
          String(notification.id),
        ]),
      ).toBeNull();
    } finally {
      sqlite.close();
    }
  });

  it('stores a deferred decision and keeps its outbox unclaimable before retryAt', async () => {
    const { db, sqlite } = createTestDb();
    try {
      const repository = new PowerSyncNotificationRepository(db);
      const notification = fact('user-deferred', 'deferred-test');
      const occurrenceKey = `${notification.id}:${NotificationChannelType.InApp}`;
      const idempotencyKey = buildIdempotencyKeyString({
        identityId: 'user-deferred',
        source: 'notification',
        occurrenceKey,
      });
      const retryAt = new Date(Date.now() + 60_000);
      await repository.save(
        notification,
        [
          {
            operationId: randomUUID(),
            identityId: 'user-deferred',
            source: 'notification',
            occurrenceKey,
            channel: NotificationChannelType.InApp,
            payloadJson: JSON.stringify({
              notificationId: String(notification.id),
            }),
            idempotencyKey,
            deferUntil: retryAt,
          },
        ],
        [
          {
            channel: NotificationChannelType.InApp,
            outcome: 'deferred',
            reason: 'dnd_active',
            retryAt,
          },
        ],
      );

      expect(
        await db.get<{ outcome: string; retry_at: string | null }>(
          'SELECT outcome, retry_at FROM notification_delivery_decisions WHERE notification_id = ?',
          [String(notification.id)],
        ),
      ).toEqual({ outcome: 'deferred', retry_at: retryAt.toISOString() });
      const adapter = new PowerSyncNotificationReliableAdapter(db);
      expect(
        await adapter.claimOutboxDispatch({
          ownerToken: 'before-retry',
          limit: 1,
        }),
      ).toHaveLength(0);
    } finally {
      sqlite.close();
    }
  });
});
