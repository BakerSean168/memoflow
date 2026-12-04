/**
 * Notification PowerSync module — convenience factory.
 * 通知 PowerSync 模块 — 便捷工厂。
 *
 * Creates a NotificationModuleInstance pre-wired with PowerSync repositories
 * and a durable SQLite outbox worker for Electron desktop database access.
 *
 * 创建预先绑定 PowerSync 仓储和持久 SQLite outbox worker 的 NotificationModuleInstance。
 * 由 Electron 入口点用于桌面数据库访问。
 */

import { randomUUID } from 'crypto';
import {
  createNotificationModule,
  type NotificationModuleInstance,
  type NotificationRuntimeContributionsInput,
} from './notification.module';
import {
  createNotificationDurableRuntime,
  type NotificationDurableRuntimePort,
  type ChannelCapabilitySpec,
  type NotificationReliableOperationPort,
} from './runtime/notification.runtime';
import {
  PowerSyncNotificationRepository,
  PowerSyncNotificationPreferenceRepository,
  NotificationInteractionPowerSyncRepository,
  PowerSyncNotificationReliableAdapter,
  NotificationRequestedPowerSyncWriterAdapter,
} from './adapters/powersync';
import type { NotificationMetricsService } from '../domain/services/notification-metrics-service';
import type { IElectronDatabase, IElectronDatabaseTransaction } from '@memoflow/desktop-contracts';
import type { UserTimeContextPort } from '@memoflow/time';
import type {
  INotificationInteractionRepository,
  INotificationRepository,
  INotificationPreferenceRepository,
} from '../domain/repositories';
import type {
  DesktopPresentationResult,
  DesktopLocalNotificationPort,
  NotificationRequestedWriterPort,
} from '@memoflow/notification-contracts';

import { revokeDesktopNotification } from './adapters/powersync/revoke-desktop-notification';

export function createDesktopLocalNotificationPort(
  db: IElectronDatabase,
): DesktopLocalNotificationPort {
  const writer = new NotificationRequestedPowerSyncWriterAdapter(db, 'desktop-local');
  return {
    enqueueNotificationRequested: (input, options) =>
      writer.enqueueNotificationRequested(input, options),
    revoke: (input, options) => {
      const tx = options.txClient;
      if (!tx || typeof tx !== 'object' || !('execute' in tx) || !('getOptional' in tx)) {
        throw new TypeError('Desktop notification revocation requires the Owner write transaction');
      }
      return revokeDesktopNotification(tx as IElectronDatabaseTransaction, input);
    },
  };
}

export { createDesktopNotificationSyncIntake } from './adapters/powersync/desktop-notification-sync-intake';

export interface CreateNotificationPowerSyncModuleOptions {
  readonly userTimeContextPort: UserTimeContextPort;
  readonly runtimeContributions?: NotificationRuntimeContributionsInput;
  readonly durableRuntime?: NotificationDurableRuntimePort;
  readonly transport?: unknown;
  readonly channelCapabilities?: ChannelCapabilitySpec[];
  readonly metricsService?: NotificationMetricsService;
}

/**
 * Host-facing notification repository set for the PowerSync lane.
 * 面向宿主暴露的 PowerSync lane 通知仓储集合。
 *
 * Contains the three domain repositories and the reliable-operation adapter
 * (the durable-runtime ingredient). `closureChecker` is intentionally NOT part
 * of the set: it is a host-owned port that desktop composers build from the
 * profile DB via `createPowerSyncClosureChecker` and pass explicitly.
 *
 * 包含三个领域仓储与可靠操作适配器（durable-runtime 原料）。
 * `closureChecker` 刻意不在此列：它是宿主持有的 Port，桌面 composer 通过
 * `createPowerSyncClosureChecker` 基于 profile DB 构建后显式传入。
 */
export interface NotificationPowerSyncRepositorySet {
  readonly notificationRepository: INotificationRepository;
  readonly notificationPreferenceRepository: INotificationPreferenceRepository;
  readonly notificationInteractionRepository: INotificationInteractionRepository;
  readonly reliableAdapter: NotificationReliableOperationPort;
  /**
   * Durable NotificationRequested writer for business handlers (NOTIF-3301).
   * Enqueues `notification.requested` envelopes into the shared outbox_messages
   * table consumed by the desktop durable runtime.
   */
  readonly requestedWriter: NotificationRequestedWriterPort;
}

/**
 * Creates PowerSync-backed notification repositories.
 * 创建基于 PowerSync 的通知仓储。
 *
 * Electron counterpart of createNotificationPrismaRepositories(): selects the
 * PowerSync adapters and returns the repository Port shape.
 *
 * 与 createNotificationPrismaRepositories() 对应的 Electron 版本：选择 PowerSync
 * 适配器并返回仓储 Port 形状。
 *
 * @param db - Electron database adapter owned by the desktop main runtime. 桌面主进程持有的 Electron 数据库适配器。
 * @param metricsService - Optional metrics service; defaults to the global instance. 可选指标服务；默认使用全局实例。
 * @returns Repository set backed by the PowerSync adapters.
 *          返回基于 PowerSync 适配器的仓储集合。
 */
export function createNotificationPowerSyncRepositories(
  db: IElectronDatabase,
  metricsService?: NotificationMetricsService,
  scope: 'shared' | 'desktop-local' = 'shared',
): NotificationPowerSyncRepositorySet {
  return {
    notificationRepository: new PowerSyncNotificationRepository(db, metricsService, scope),
    notificationPreferenceRepository: new PowerSyncNotificationPreferenceRepository(db),
    notificationInteractionRepository: new NotificationInteractionPowerSyncRepository(db, scope),
    reliableAdapter: new PowerSyncNotificationReliableAdapter(db, metricsService, scope),
    requestedWriter: new NotificationRequestedPowerSyncWriterAdapter(db, scope),
  };
}

export interface DesktopTransportAckRecord {
  readonly ackId: string;
  readonly status: 'delivering' | 'delivered' | 'failed' | 'suppressed';
  readonly timestamp: number;
  readonly error?: string;
  readonly payloadJson?: string;
}

export interface DesktopTransportAckStore {
  getAck(
    idempotencyKey: string,
  ): Promise<DesktopTransportAckRecord | null> | DesktopTransportAckRecord | null;
  saveAck(idempotencyKey: string, record: DesktopTransportAckRecord): Promise<void> | void;
}

export class MemoryDesktopTransportAckStore implements DesktopTransportAckStore {
  private readonly acks = new Map<string, DesktopTransportAckRecord>();

  getAck(idempotencyKey: string): DesktopTransportAckRecord | null {
    return this.acks.get(idempotencyKey) ?? null;
  }

  saveAck(idempotencyKey: string, record: DesktopTransportAckRecord): void {
    this.acks.set(idempotencyKey, record);
  }
}

export class PowerSyncDesktopTransportAckStore implements DesktopTransportAckStore {
  private readonly memoryStore = new MemoryDesktopTransportAckStore();
  private tableInitialized = false;

  constructor(
    private readonly db: IElectronDatabase,
    private readonly scope: 'shared' | 'routine-local' | 'desktop-local' = 'shared',
  ) {}

  private get ackTable(): string {
    return this.scope !== 'shared'
      ? 'routine_local_desktop_delivery_acks'
      : 'desktop_delivery_acks';
  }

  private async ensureTable(): Promise<void> {
    if (this.tableInitialized) return;
    if (this.scope !== 'shared') {
      this.tableInitialized = true;
      return;
    }
    try {
      await this.db.execute(`
        CREATE TABLE IF NOT EXISTS desktop_delivery_acks (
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
      this.tableInitialized = true;
    } catch {
      // Ignore if table is created externally
    }
  }

  async getAck(idempotencyKey: string): Promise<DesktopTransportAckRecord | null> {
    const mem = this.memoryStore.getAck(idempotencyKey);
    if (mem) return mem;

    await this.ensureTable();

    try {
      const row = await this.db.getOptional<{
        idempotency_key: string;
        status: string;
        ack_id: string | null;
        payload_json: string | null;
        error: string | null;
        created_at: string;
        updated_at: string;
      }>(
        `SELECT idempotency_key, status, ack_id, payload_json, error, created_at, updated_at
         FROM ${this.ackTable}
         WHERE idempotency_key = ?
         LIMIT 1`,
        [idempotencyKey],
      );

      if (row) {
        const statusStr = row.status;
        const rec: DesktopTransportAckRecord = {
          ackId: row.ack_id ?? '',
          status:
            statusStr === 'delivering'
              ? 'delivering'
              : statusStr === 'delivered'
                ? 'delivered'
                : statusStr === 'suppressed'
                  ? 'suppressed'
                  : 'failed',
          timestamp: row.updated_at ? new Date(row.updated_at).getTime() : Date.now(),
          error: row.error ?? undefined,
          payloadJson: row.payload_json ?? undefined,
        };
        this.memoryStore.saveAck(idempotencyKey, rec);
        return rec;
      }
    } catch {
      // Fall back if query fails
    }

    return null;
  }

  async saveAck(idempotencyKey: string, record: DesktopTransportAckRecord): Promise<void> {
    await this.ensureTable();

    const nowIso = new Date().toISOString();
    await this.db.writeTransaction(async (tx) => {
      const existing = await tx.getOptional(
        `SELECT id FROM ${this.ackTable} WHERE idempotency_key = ? LIMIT 1`,
        [idempotencyKey],
      );
      if (existing) {
        await tx.execute(
          `UPDATE ${this.ackTable} SET
             status = ?, ack_id = ?, payload_json = COALESCE(?, payload_json),
             error = ?, updated_at = ?
           WHERE idempotency_key = ?`,
          [
            record.status,
            record.ackId ?? null,
            record.payloadJson ?? null,
            record.error ?? null,
            nowIso,
            idempotencyKey,
          ],
        );
      } else {
        await tx.execute(
          `INSERT INTO ${this.ackTable}
             (id, idempotency_key, status, ack_id, payload_json, error, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            idempotencyKey,
            idempotencyKey,
            record.status,
            record.ackId ?? null,
            record.payloadJson ?? null,
            record.error ?? null,
            nowIso,
            nowIso,
          ],
        );
      }
      const saved = await tx.getOptional<{
        status: string;
        ack_id: string | null;
      }>(`SELECT status, ack_id FROM ${this.ackTable} WHERE idempotency_key = ? LIMIT 1`, [
        idempotencyKey,
      ]);
      if (!saved || saved.status !== record.status || saved.ack_id !== (record.ackId ?? null)) {
        throw new Error(
          `Failed to save desktop delivery ack for idempotencyKey '${idempotencyKey}': expected one row affected`,
        );
      }
    });
    this.memoryStore.saveAck(idempotencyKey, record);
  }
}

/**
 * Desktop transport for the custom Electron notification renderer.
 * A delivered acknowledgement requires the injected renderer to confirm presentation.
 * Missing renderers and failed presentation produce failed acknowledgements for retry;
 * suppressed presentation produces a skipped acknowledgement. There is no native fallback.
 */
export function createDefaultElectronDesktopTransport(optionsOrDb?: unknown): unknown {
  let ackStore: DesktopTransportAckStore;
  let renderer:
    | ((
        dto: unknown,
        context?: unknown,
      ) => DesktopPresentationResult | Promise<DesktopPresentationResult>)
    | null = null;
  if (optionsOrDb && typeof optionsOrDb === 'object') {
    const opts = optionsOrDb as Record<string, unknown>;
    if (typeof opts.renderer === 'function') {
      renderer = opts.renderer as (
        dto: unknown,
        context?: unknown,
      ) => DesktopPresentationResult | Promise<DesktopPresentationResult>;
    }
    if ('getAck' in opts && 'saveAck' in opts) {
      ackStore = opts as unknown as DesktopTransportAckStore;
    } else if ('ackStore' in opts && opts.ackStore) {
      ackStore = opts.ackStore as DesktopTransportAckStore;
    } else if ('execute' in opts && typeof opts.execute === 'function') {
      ackStore = new PowerSyncDesktopTransportAckStore(opts as unknown as IElectronDatabase);
    } else if ('db' in opts && opts.db) {
      ackStore = new PowerSyncDesktopTransportAckStore(
        opts.db as IElectronDatabase,
        opts.scope === 'desktop-local' ? 'desktop-local' : 'shared',
      );
    } else {
      ackStore = new MemoryDesktopTransportAckStore();
    }
  } else {
    ackStore = new MemoryDesktopTransportAckStore();
  }

  const inFlight = new Map<string, Promise<DesktopTransportAckRecord>>();
  const deliver = async (dto: unknown, context?: unknown): Promise<DesktopTransportAckRecord> => {
    const deliveryCtx = context as
      | { idempotencyKey?: string; deliveryId?: string; identityId?: string }
      | undefined;
    const idempotencyKey = deliveryCtx?.idempotencyKey;

    if (idempotencyKey) {
      const existing = await ackStore.getAck(idempotencyKey);
      if (existing?.status === 'delivered' || existing?.status === 'suppressed') {
        return {
          ackId: existing.ackId,
          status: existing.status,
          timestamp: existing.timestamp,
          error: existing.error,
        };
      }
    }

    const ackId = randomUUID();
    const timestamp = Date.now();

    if (idempotencyKey) {
      await ackStore.saveAck(idempotencyKey, {
        ackId,
        status: 'delivering',
        timestamp,
      });
    }

    try {
      if (renderer) {
        const rendered = await renderer(dto, context);
        if (typeof rendered === 'object' && rendered.status === 'suppressed') {
          const suppressedAck: DesktopTransportAckRecord = {
            ackId,
            status: 'suppressed',
            timestamp: Date.now(),
            error: rendered.reason,
          };
          if (idempotencyKey) await ackStore.saveAck(idempotencyKey, suppressedAck);
          return suppressedAck;
        }
        if (rendered !== true) {
          throw new Error('Desktop notification renderer is unavailable or declined delivery');
        }
        const deliveredAck = {
          ackId,
          status: 'delivered' as const,
          timestamp: Date.now(),
        };
        if (idempotencyKey) {
          await ackStore.saveAck(idempotencyKey, deliveredAck);
        }
        return deliveredAck;
      }

      // Custom presentation must acknowledge delivery; no native fallback may forge success.
      throw new Error('Desktop notification renderer is unavailable');
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      const failedAck = {
        ackId,
        status: 'failed' as const,
        timestamp,
        error: errorMsg,
      };
      if (idempotencyKey) {
        await ackStore.saveAck(idempotencyKey, failedAck);
      }
      return failedAck;
    }
  };

  return {
    getAckStore() {
      return ackStore;
    },
    async getAck(idempotencyKey: string) {
      return ackStore.getAck(idempotencyKey);
    },
    deliver(dto: unknown, context?: unknown) {
      const key = (context as { idempotencyKey?: string } | undefined)?.idempotencyKey;
      if (!key) return deliver(dto, context);
      const existing = inFlight.get(key);
      if (existing) return existing;
      const pending = deliver(dto, context).finally(() => inFlight.delete(key));
      inFlight.set(key, pending);
      return pending;
    },
  };
}

/**
 * Creates a notification module instance backed by PowerSync repositories and SQLite durable worker.
 * 创建由 PowerSync 仓储和 SQLite 持久 worker 支持的通知模块实例。
 */

/**
 * Desktop PowerSync closure gate (see reminder createPowerSyncClosureChecker).
 * Fails closed when the local Account row is missing/not Active or a local
 * closure-request marker exists (requested/revoking window).
 */
export function createPowerSyncClosureChecker(
  db: IElectronDatabase,
): (identityId: string) => Promise<boolean> {
  return async (identityId: string): Promise<boolean> => {
    try {
      const row = await db.getOptional<{ status: string }>(
        'SELECT status FROM accounts WHERE id = ? LIMIT 1',
        [identityId],
      );
      if (!row || row.status !== 'Active') {
        return true;
      }
      const marker = await db.getOptional<{ identity_id: string }>(
        'SELECT identity_id FROM account_closure_requested WHERE identity_id = ? LIMIT 1',
        [identityId],
      );
      return marker !== null;
    } catch {
      return true; // fail-closed on query failure
    }
  };
}

export function createNotificationPowerSyncModule(
  db: IElectronDatabase,
  options?: NotificationRuntimeContributionsInput | CreateNotificationPowerSyncModuleOptions,
): NotificationModuleInstance {
  let runtimeContributions: NotificationRuntimeContributionsInput | undefined;
  let durableRuntime: NotificationDurableRuntimePort | undefined;
  let transport: unknown | undefined;
  let channelCapabilities: ChannelCapabilitySpec[] | undefined;
  let metricsService: NotificationMetricsService | undefined;
  let userTimeContextPort: UserTimeContextPort | undefined;

  if (options) {
    if (
      'durableRuntime' in options ||
      'runtimeContributions' in options ||
      'transport' in options ||
      'channelCapabilities' in options ||
      'metricsService' in options ||
      'userTimeContextPort' in options
    ) {
      const opts = options as CreateNotificationPowerSyncModuleOptions;
      durableRuntime = opts.durableRuntime;
      runtimeContributions = opts.runtimeContributions;
      transport = opts.transport;
      channelCapabilities = opts.channelCapabilities;
      metricsService = opts.metricsService;
      userTimeContextPort = opts.userTimeContextPort;
    } else if (Array.isArray(options)) {
      runtimeContributions = options as NotificationRuntimeContributionsInput;
    }
  }

  if (!userTimeContextPort) {
    throw new Error('[FAIL-CLOSED] createNotificationPowerSyncModule requires userTimeContextPort');
  }

  const repositories = createNotificationPowerSyncRepositories(db, metricsService);
  const notificationRepository = repositories.notificationRepository;
  const closureChecker = createPowerSyncClosureChecker(db);

  if (!durableRuntime) {
    // Preserve the historical desktop default: InApp + Desktop capabilities
    // and a fail-closed PowerSync closure checker. Hosts may override both by
    // passing explicit `channelCapabilities` / `transport` / `durableRuntime`.
    const powerSyncReliableAdapter = repositories.reliableAdapter;
    const desktopTransport = transport ?? createDefaultElectronDesktopTransport(db);
    durableRuntime = createNotificationDurableRuntime({
      notificationRepository,
      preferenceRepository: repositories.notificationPreferenceRepository,
      closureChecker,
      userTimeContextPort,
      reliableAdapter: powerSyncReliableAdapter,
      channelCapabilities: channelCapabilities ?? [
        { channelType: 'InApp', status: 'available' },
        { channelType: 'Desktop', status: 'available' },
      ],
      transport: desktopTransport,
      metricsService,
    });
  }

  return createNotificationModule({
    notificationRepository,
    preferenceRepository: repositories.notificationPreferenceRepository,
    interactionRepository: repositories.notificationInteractionRepository,
    durableRuntime,
    runtimeContributions: runtimeContributions ?? [durableRuntime],
    closureChecker,
    userTimeContextPort,
  });
}

// Re-export adapters for consumers that need direct access.
export {
  PowerSyncNotificationRepository,
  PowerSyncNotificationPreferenceRepository,
  PowerSyncNotificationReliableAdapter,
  NotificationRequestedPowerSyncWriterAdapter,
};
