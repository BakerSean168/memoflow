/**
 * PowerSyncNotificationReliableAdapter - PowerSync / SQLite implementation of NotificationReliableOperationPort.
 * PowerSync / SQLite 实现的 NotificationReliableOperationPort。
 *
 * Implements LeaseClaim semantics, durable outbox intent persistence, idempotency check,
 * stale owner fencing, dead-letter query & replay, and receipt mapping for Electron desktop databases.
 */

import { randomUUID } from '@memoflow/shared-primitives';
import type { IElectronDatabase } from '@memoflow/desktop-contracts';
import {
  decodeIsoInstant,
  decodeNullableIsoInstant,
  encodeIsoInstant,
  encodeNullableIsoInstant,
  sqliteIsoInstantMsExpr,
} from '@memoflow/time';
import {
  assertValidBusinessOperationReceipt,
  buildIdempotencyKeyString,
  type BusinessOperationReceipt,
  type DeliveryAttempt,
  type LeaseClaim,
  LeaseFencingException,
  type NotificationOutboxDispatchInput,
  NotificationOutboxDispatchInputSchema,
  type NotificationReliableOperationPort,
} from '@memoflow/reliable-messaging-contracts';
import type { NotificationMetricsService } from '../../../domain/services/notification-metrics-service';
import { OUTBOX_MESSAGES_INDEX_DDLS, OUTBOX_MESSAGES_TABLE_DDL } from '../../../../powersync-ddl';

export interface PowerSyncOutboxRow {
  id: string;
  identity_id: string;
  notification_id: string;
  source: string;
  occurrence_key: string;
  channel: string;
  payload_json: string;
  idempotency_key: string;
  status: string;
  attempt: number;
  owner_token: string | null;
  claim_id: string | null;
  fencing_token: number;
  lease_expires_at: string | null;
  last_heartbeat_at: string | null;
  heartbeat_interval_ms: number | null;
  last_error: string | null;
  next_retry_at: string | null;
  dead_letter_at: string | null;
  correlation_id: string | null;
  causation_id: string | null;
  attempts_history_json: string | null;
  created_at: string;
  updated_at: string;
  finished_at: string | null;
}

/**
 * Shared outbox (outbox_messages) row.
 *
 * Field semantics follow the Prisma/PostgreSQL shared outbox (OutboxMessage):
 *  - `next_retry_at` is the single backoff/availability column: a row is claimable
 *    again only when `next_retry_at IS NULL OR next_retry_at <= now`. On claim it is
 *    set to the lease deadline (row is not reclaimable while the lease is live), on
 *    completion it is set to the next available time (retry backoff) or now (terminal).
 *  - `lease_expires_at` is the exclusive lease deadline (fencing window).
 *  - There is deliberately NO second `available_at`/`next_available_at` column:
 *    splitting the same timestamp across two columns lets backoff be ignored, which
 *    is exactly the Prisma-semantics mismatch this row shape must not reintroduce.
 */
export interface PowerSyncSharedOutboxRow {
  id: string;
  aggregate_type: string;
  aggregate_id: string;
  message_type: string;
  payload_json: string;
  status: string;
  attempts: number;
  owner_token: string | null;
  claim_id: string | null;
  fencing_token: number;
  lease_expires_at: string | null;
  last_heartbeat_at: string | null;
  last_error: string | null;
  next_retry_at: string | null;
  identity_id: string | null;
  idempotency_key: string | null;
  created_at: string;
  updated_at: string;
  correlation_id: string;
  causation_id: string | null;
  schema_version: number;
  dispatched_at: string | null;
}

function formatResourceKey(notificationId: string, occurrenceKey: string): string {
  return occurrenceKey.startsWith('notification:')
    ? occurrenceKey
    : `notification:${notificationId}:${occurrenceKey}`;
}

export function encodeReceiptCursor(updatedAtIso: string, operationId: string): string {
  return `${updatedAtIso}|${operationId}`;
}

export function decodeReceiptCursor(cursor: string | null | undefined): {
  cursorTs: Date;
  cursorId: string;
  valid: boolean;
} {
  const raw = cursor ?? '';
  if (!raw) {
    return { cursorTs: new Date(0), cursorId: '', valid: false };
  }

  const sep = raw.indexOf('|');
  if (sep !== -1) {
    const ms = decodeIsoInstant(raw.slice(0, sep), { onInvalid: 'null' });
    const id = raw.slice(sep + 1);
    if (ms !== null && id.length > 0) {
      return { cursorTs: new Date(ms), cursorId: id, valid: true };
    }
  }

  const colonSep = raw.lastIndexOf(':');
  if (colonSep !== -1) {
    const prefix = raw.slice(0, colonSep);
    const id = raw.slice(colonSep + 1);
    if (/^\d+$/.test(prefix)) {
      const ms = Number(prefix);
      if (!isNaN(ms) && ms > 0 && id.length > 0) {
        return { cursorTs: new Date(ms), cursorId: id, valid: true };
      }
    }
  }

  const ms = decodeIsoInstant(raw, { onInvalid: 'null' });
  if (ms !== null) {
    return { cursorTs: new Date(ms), cursorId: '', valid: true };
  }

  return { cursorTs: new Date(0), cursorId: '', valid: false };
}

function extractNotificationIdFromPayload(payloadJson: string): string | null {
  try {
    const payload = JSON.parse(payloadJson);
    const raw = payload?.notificationId;
    if (typeof raw === 'string' && raw.length > 0) {
      return raw;
    }
  } catch {
    // fall through
  }
  return null;
}

export function mapPowerSyncOutboxToReceipt(row: PowerSyncOutboxRow): BusinessOperationReceipt {
  let lease: LeaseClaim | null = null;

  if (row.lease_expires_at && row.owner_token && row.claim_id) {
    lease = {
      schemaVersion: 1,
      resourceKey: formatResourceKey(row.notification_id, row.occurrence_key),
      claimId: row.claim_id,
      fencingToken: Number(row.fencing_token ?? 0),
      ownerToken: row.owner_token,
      expiresAt: encodeIsoInstant(decodeIsoInstant(row.lease_expires_at)),
      lastHeartbeatAt: encodeNullableIsoInstant(decodeNullableIsoInstant(row.last_heartbeat_at)),
      heartbeatIntervalMs: row.heartbeat_interval_ms ? Number(row.heartbeat_interval_ms) : null,
    };
  }

  let attemptsHistory: DeliveryAttempt[] = [];
  if (row.attempts_history_json) {
    try {
      attemptsHistory = JSON.parse(row.attempts_history_json);
    } catch {
      attemptsHistory = [];
    }
  }

  const rawReceipt = {
    schemaVersion: 1,
    operationId: row.id,
    identityId: row.identity_id,
    source: row.source,
    occurrenceKey: row.occurrence_key,
    idempotencyKey: row.idempotency_key,
    status: row.status as BusinessOperationReceipt['status'],
    attempt: Number(row.attempt ?? 0),
    lease,
    lastError: row.last_error ?? null,
    nextRetryAt: encodeNullableIsoInstant(decodeNullableIsoInstant(row.next_retry_at)),
    deadLetterAt: encodeNullableIsoInstant(decodeNullableIsoInstant(row.dead_letter_at)),
    correlationId: row.correlation_id ?? null,
    causationId: row.causation_id ?? null,
    attemptsHistory,
    createdAt: encodeIsoInstant(decodeIsoInstant(row.created_at)),
    updatedAt: encodeIsoInstant(decodeIsoInstant(row.updated_at)),
    finishedAt: encodeNullableIsoInstant(decodeNullableIsoInstant(row.finished_at)),
  };

  return assertValidBusinessOperationReceipt(rawReceipt);
}

export function mapPowerSyncOutboxToNotificationDispatchOutbox(
  row: PowerSyncOutboxRow,
): import('@memoflow/database').NotificationDispatchOutbox {
  const leaseExpiresAt = decodeNullableIsoInstant(row.lease_expires_at);
  const lastHeartbeatAt = decodeNullableIsoInstant(row.last_heartbeat_at);
  const nextRetryAt = decodeNullableIsoInstant(row.next_retry_at);
  const deadLetterAt = decodeNullableIsoInstant(row.dead_letter_at);
  const finishedAt = decodeNullableIsoInstant(row.finished_at);
  return {
    id: row.id,
    identityId: row.identity_id,
    notificationId: row.notification_id,
    source: row.source,
    occurrenceKey: row.occurrence_key,
    channel: row.channel,
    payloadJson: row.payload_json,
    idempotencyKey: row.idempotency_key,
    status: row.status,
    attempt: Number(row.attempt ?? 0),
    ownerToken: row.owner_token ?? null,
    claimId: row.claim_id ?? null,
    fencingToken: Number(row.fencing_token ?? 0),
    leaseExpiresAt: leaseExpiresAt == null ? null : new Date(leaseExpiresAt),
    lastHeartbeatAt: lastHeartbeatAt == null ? null : new Date(lastHeartbeatAt),
    heartbeatIntervalMs: row.heartbeat_interval_ms ? Number(row.heartbeat_interval_ms) : null,
    lastError: row.last_error ?? null,
    nextRetryAt: nextRetryAt == null ? null : new Date(nextRetryAt),
    deadLetterAt: deadLetterAt == null ? null : new Date(deadLetterAt),
    correlationId: row.correlation_id ?? null,
    causationId: row.causation_id ?? null,
    attemptsHistoryJson: row.attempts_history_json ?? null,
    createdAt: new Date(decodeIsoInstant(row.created_at)),
    updatedAt: new Date(decodeIsoInstant(row.updated_at)),
    finishedAt: finishedAt == null ? null : new Date(finishedAt),
  };
}

export function mapPowerSyncSharedOutboxToOutboxMessage(
  row: PowerSyncSharedOutboxRow,
): import('@memoflow/database').OutboxMessage {
  const dispatchedAt = decodeNullableIsoInstant(row.dispatched_at);
  const leaseExpiresAt = decodeNullableIsoInstant(row.lease_expires_at);
  const lastHeartbeatAt = decodeNullableIsoInstant(row.last_heartbeat_at);
  return {
    id: row.id,
    identityId: row.identity_id ?? null,
    messageType: row.message_type,
    schemaVersion: Number(row.schema_version ?? 1),
    correlationId: row.correlation_id,
    causationId: row.causation_id ?? null,
    payloadJson: row.payload_json,
    idempotencyKey: row.idempotency_key ?? null,
    status: row.status,
    attempts: Number(row.attempts ?? 0),
    // `next_retry_at` carries the OutboxMessage.availableAt availability semantics:
    // the earliest time the row may be processed again (lease boundary while
    // running, backoff deadline while retryable). Falls back to created_at for
    // rows that have never been claimed (NULL backoff column).
    availableAt: new Date(decodeIsoInstant(row.next_retry_at || row.created_at)),
    lastError: row.last_error ?? null,
    dispatchedAt: dispatchedAt == null ? null : new Date(dispatchedAt),
    createdAt: new Date(decodeIsoInstant(row.created_at)),
    ownerToken: row.owner_token ?? null,
    claimId: row.claim_id ?? null,
    fencingToken: row.fencing_token ? Number(row.fencing_token) : null,
    leaseExpiresAt: leaseExpiresAt == null ? null : new Date(leaseExpiresAt),
    lastHeartbeatAt: lastHeartbeatAt == null ? null : new Date(lastHeartbeatAt),
  };
}

export class PowerSyncNotificationReliableAdapter implements NotificationReliableOperationPort {
  private tableInitialized = false;

  constructor(
    private readonly db: IElectronDatabase,
    private readonly metricsService?: NotificationMetricsService,
    private readonly scope: 'shared' | 'routine-local' | 'desktop-local' = 'shared',
  ) {}

  private get dispatchTable(): string {
    return this.scope !== 'shared'
      ? 'routine_local_notification_dispatch_outbox'
      : 'notification_dispatch_outbox';
  }

  private get requestedTable(): string {
    return this.scope !== 'shared'
      ? 'routine_local_notification_requested_outbox'
      : 'outbox_messages';
  }

  private async ensureTablesExist(): Promise<void> {
    if (this.tableInitialized) return;
    // `${this.dispatchTable}` and `desktop_delivery_acks` are owned by the
    // canonical PowerSync schema. At runtime they are writable SQLite views, so
    // this adapter must never try to create tables or indexes for them. Only the
    // shared `${this.requestedTable}` table is adapter-owned local SQLite state.
    if (this.scope !== 'shared') {
      this.tableInitialized = true;
      return;
    }
    await this.db.execute(OUTBOX_MESSAGES_TABLE_DDL);
    for (const indexDdl of OUTBOX_MESSAGES_INDEX_DDLS) {
      await this.db.execute(indexDdl);
    }
    this.tableInitialized = true;
  }

  async dispatchOutbox(
    input: NotificationOutboxDispatchInput,
    options?: { notificationId?: string },
  ): Promise<BusinessOperationReceipt> {
    await this.ensureTablesExist();
    const validatedInput = NotificationOutboxDispatchInputSchema.parse(input);
    if (this.scope === 'routine-local' && validatedInput.source !== 'routine-local') {
      throw new TypeError('Routine-local notification storage requires a routine-local source.');
    }
    const nowIso = new Date().toISOString();

    const existing = await this.db.getOptional<PowerSyncOutboxRow>(
      `SELECT * FROM ${this.dispatchTable} WHERE idempotency_key = ? LIMIT 1`,
      [validatedInput.idempotencyKey],
    );
    if (existing) {
      return mapPowerSyncOutboxToReceipt(existing);
    }

    const notificationId =
      options?.notificationId ?? extractNotificationIdFromPayload(validatedInput.payloadJson);
    if (!notificationId) {
      throw new Error(
        `[FAIL-FAST] dispatchOutbox requires an explicit notificationId (options.notificationId or payloadJson.notificationId). ` +
          `It must NOT be derived from occurrenceKey '${validatedInput.occurrenceKey}'.`,
      );
    }

    try {
      await this.db.execute(
        `INSERT INTO ${this.dispatchTable} (
          id, identity_id, notification_id, source, occurrence_key, channel,
          payload_json, idempotency_key, status, attempt, fencing_token, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, 0, ?, ?)`,
        [
          validatedInput.operationId,
          validatedInput.identityId,
          notificationId,
          validatedInput.source,
          validatedInput.occurrenceKey,
          validatedInput.channel,
          validatedInput.payloadJson,
          validatedInput.idempotencyKey,
          nowIso,
          nowIso,
        ],
      );

      this.metricsService?.recordPersisted();

      const created = await this.db.get<PowerSyncOutboxRow>(
        `SELECT * FROM ${this.dispatchTable} WHERE id = ? LIMIT 1`,
        [validatedInput.operationId],
      );
      return mapPowerSyncOutboxToReceipt(created);
    } catch (err) {
      const reFetched = await this.db.getOptional<PowerSyncOutboxRow>(
        `SELECT * FROM ${this.dispatchTable} WHERE idempotency_key = ? LIMIT 1`,
        [validatedInput.idempotencyKey],
      );
      if (!reFetched) throw err;
      return mapPowerSyncOutboxToReceipt(reFetched);
    }
  }

  async claimOutboxDispatch(input: {
    ownerToken: string;
    leaseDurationMs?: number;
    limit?: number;
  }): Promise<
    Array<{
      claimed: boolean;
      lease: LeaseClaim | null;
      receipt: BusinessOperationReceipt;
      outbox: import('@memoflow/database').NotificationDispatchOutbox;
    }>
  > {
    await this.ensureTablesExist();
    const nowMs = Date.now();
    const nowIso = encodeIsoInstant(nowMs);
    const leaseDurationMs = input.leaseDurationMs || 30000;
    const limit = input.limit || 10;
    const nextRetryExpr = sqliteIsoInstantMsExpr('next_retry_at');
    const leaseExpr = sqliteIsoInstantMsExpr('lease_expires_at');

    const candidates = await this.db.getAll<PowerSyncOutboxRow>(
      `SELECT * FROM ${this.dispatchTable}
        WHERE status = 'pending'
           OR (status = 'retryable' AND (next_retry_at IS NULL OR ${nextRetryExpr} <= ?))
           OR (status = 'running' AND lease_expires_at IS NOT NULL AND ${leaseExpr} < ?)
        ORDER BY ${sqliteIsoInstantMsExpr('created_at')} ASC
        LIMIT ?`,
      [nowMs, nowMs, limit],
    );

    const results = [];

    for (const candidate of candidates) {
      const newFencingToken = (candidate.fencing_token || 0) + 1;
      const newClaimId = randomUUID();
      const newLeaseExpiresAtIso = encodeIsoInstant(nowMs + leaseDurationMs);

      const updated = await this.db.writeTransaction(async (tx) => {
        const eligible = await tx.getOptional(
          `SELECT id FROM ${this.dispatchTable} WHERE id = ?
            AND fencing_token = ?
            AND (
              status = 'pending'
              OR (status = 'retryable' AND (next_retry_at IS NULL OR ${nextRetryExpr} <= ?))
              OR (status = 'running' AND lease_expires_at IS NOT NULL AND ${leaseExpr} < ?)
            )`,
          [candidate.id, candidate.fencing_token, nowMs, nowMs],
        );
        if (!eligible) return null;
        await tx.execute(
          `UPDATE ${this.dispatchTable}
            SET owner_token = ?,
                claim_id = ?,
                fencing_token = ?,
                lease_expires_at = ?,
                last_heartbeat_at = ?,
                heartbeat_interval_ms = ?,
                status = 'running',
                next_retry_at = NULL,
                attempt = attempt + 1,
                updated_at = ?
          WHERE id = ?
            AND fencing_token = ?
            AND (
              status = 'pending'
              OR (status = 'retryable' AND (next_retry_at IS NULL OR ${nextRetryExpr} <= ?))
              OR (status = 'running' AND lease_expires_at IS NOT NULL AND ${leaseExpr} < ?)
            )`,
          [
            input.ownerToken,
            newClaimId,
            newFencingToken,
            newLeaseExpiresAtIso,
            nowIso,
            Math.max(1, Math.floor(leaseDurationMs / 3)),
            nowIso,
            candidate.id,
            candidate.fencing_token,
            nowMs,
            nowMs,
          ],
        );

        return tx.get<PowerSyncOutboxRow>(
          `SELECT * FROM ${this.dispatchTable} WHERE id = ? LIMIT 1`,
          [candidate.id],
        );
      });

      if (updated) {
        const receipt = mapPowerSyncOutboxToReceipt(updated);
        results.push({
          claimed: true,
          lease: receipt.lease,
          receipt,
          outbox: mapPowerSyncOutboxToNotificationDispatchOutbox(updated),
        });
      }
    }

    return results;
  }

  async heartbeatLease(input: {
    claimId: string;
    ownerToken: string;
    fencingToken: number;
    notificationId: string;
    occurrenceKey: string;
    leaseDurationMs?: number;
  }): Promise<{
    renewed: boolean;
    lease: LeaseClaim | null;
    receipt: BusinessOperationReceipt;
  }> {
    await this.ensureTablesExist();
    const nowMs = Date.now();
    const nowIso = encodeIsoInstant(nowMs);
    const leaseDurationMs = input.leaseDurationMs || 30000;
    const newLeaseExpiresAtIso = encodeIsoInstant(nowMs + leaseDurationMs);
    const leaseExpr = sqliteIsoInstantMsExpr('lease_expires_at');

    return this.db.writeTransaction(async (tx) => {
      const eligible = await tx.getOptional(
        `SELECT id FROM ${this.dispatchTable}
          WHERE (claim_id = ? OR id = ?)
            AND owner_token = ?
            AND fencing_token = ?
            AND status = 'running'
            AND ${leaseExpr} > ?`,
        [input.claimId, input.claimId, input.ownerToken, input.fencingToken, nowMs],
      );
      if (eligible) {
        await tx.execute(
          `UPDATE ${this.dispatchTable}
          SET last_heartbeat_at = ?,
              lease_expires_at = ?,
              updated_at = ?
        WHERE (claim_id = ? OR id = ?)
          AND owner_token = ?
          AND fencing_token = ?
          AND status = 'running'
          AND ${leaseExpr} > ?`,
          [
            nowIso,
            newLeaseExpiresAtIso,
            nowIso,
            input.claimId,
            input.claimId,
            input.ownerToken,
            input.fencingToken,
            nowMs,
          ],
        );

        const updated = await tx.get<PowerSyncOutboxRow>(
          `SELECT * FROM ${this.dispatchTable} WHERE claim_id = ? OR id = ? LIMIT 1`,
          [input.claimId, input.claimId],
        );
        const receipt = mapPowerSyncOutboxToReceipt(updated);
        return { renewed: true, lease: receipt.lease, receipt };
      }

      const existing = await tx.getOptional<PowerSyncOutboxRow>(
        `SELECT * FROM ${this.dispatchTable} WHERE claim_id = ? OR id = ? LIMIT 1`,
        [input.claimId, input.claimId],
      );

      if (!existing) {
        throw new LeaseFencingException(
          formatResourceKey(input.notificationId, input.occurrenceKey),
          `Dispatch Outbox '${input.claimId}' not found.`,
        );
      }

      if (existing.fencing_token !== input.fencingToken) {
        throw new LeaseFencingException(
          formatResourceKey(input.notificationId, input.occurrenceKey),
          `Stale fencing token: expected ${input.fencingToken}, active is ${existing.fencing_token}`,
          existing.fencing_token,
          input.fencingToken,
        );
      }

      if (existing.owner_token !== input.ownerToken) {
        throw new LeaseFencingException(
          formatResourceKey(input.notificationId, input.occurrenceKey),
          `Owner token mismatch: active owner is '${existing.owner_token}', incoming is '${input.ownerToken}'`,
        );
      }

      const receipt = mapPowerSyncOutboxToReceipt(existing);
      return { renewed: false, lease: null, receipt };
    });
  }

  async recordDeliveryReceipt(
    receipt: BusinessOperationReceipt,
    claimContext?: { ownerToken?: string; fencingToken?: number },
  ): Promise<BusinessOperationReceipt> {
    await this.ensureTablesExist();
    const validatedReceipt = assertValidBusinessOperationReceipt(receipt);
    const isTerminal = ['succeeded', 'skipped', 'failed', 'cancelled', 'dead_letter'].includes(
      validatedReceipt.status,
    );

    const ownerToken = claimContext?.ownerToken ?? validatedReceipt.lease?.ownerToken;
    const fencingToken = claimContext?.fencingToken ?? validatedReceipt.lease?.fencingToken;
    const nowIso = new Date().toISOString();

    const whereClauses: string[] = ['(idempotency_key = ? OR id = ?)'];
    const params: unknown[] = [validatedReceipt.idempotencyKey, validatedReceipt.operationId];

    if (ownerToken !== undefined && ownerToken !== null) {
      whereClauses.push('owner_token = ?');
      params.push(ownerToken);
    }

    if (fencingToken !== undefined && fencingToken !== null) {
      whereClauses.push('fencing_token = ?');
      params.push(fencingToken);
    }

    if (ownerToken !== undefined || fencingToken !== undefined) {
      whereClauses.push("status = 'running'");
    }

    const finishedAtIso = validatedReceipt.finishedAt
      ? new Date(validatedReceipt.finishedAt).toISOString()
      : isTerminal && validatedReceipt.status !== 'dead_letter'
        ? nowIso
        : null;

    const setClauses: string[] = [
      'status = ?',
      'attempt = ?',
      'last_error = ?',
      'next_retry_at = ?',
      'dead_letter_at = ?',
      'finished_at = ?',
      'owner_token = ?',
      'claim_id = ?',
      'lease_expires_at = ?',
      'attempts_history_json = ?',
      'updated_at = ?',
    ];

    const updateParams = [
      validatedReceipt.status,
      validatedReceipt.attempt,
      validatedReceipt.lastError ?? null,
      validatedReceipt.nextRetryAt ? new Date(validatedReceipt.nextRetryAt).toISOString() : null,
      validatedReceipt.deadLetterAt ? new Date(validatedReceipt.deadLetterAt).toISOString() : null,
      finishedAtIso,
      isTerminal ? null : (ownerToken ?? null),
      isTerminal ? null : (validatedReceipt.lease?.claimId ?? null),
      isTerminal
        ? null
        : validatedReceipt.lease?.expiresAt
          ? new Date(validatedReceipt.lease.expiresAt).toISOString()
          : null,
      validatedReceipt.attemptsHistory ? JSON.stringify(validatedReceipt.attemptsHistory) : null,
      nowIso,
      ...params,
    ];

    return this.db.writeTransaction(async (tx) => {
      const eligible = await tx.getOptional(
        `SELECT id FROM ${this.dispatchTable} WHERE ${whereClauses.join(' AND ')}`,
        params,
      );
      if (eligible) {
        await tx.execute(
          `UPDATE ${this.dispatchTable} SET ${setClauses.join(', ')} WHERE ${whereClauses.join(' AND ')}`,
          updateParams,
        );

        const updated = await tx.get<PowerSyncOutboxRow>(
          `SELECT * FROM ${this.dispatchTable} WHERE idempotency_key = ? OR id = ? LIMIT 1`,
          [validatedReceipt.idempotencyKey, validatedReceipt.operationId],
        );
        const ret = mapPowerSyncOutboxToReceipt(updated);
        (ret as unknown as Record<string, unknown>).applied = true;
        return ret;
      }

      const existing = await tx.getOptional<PowerSyncOutboxRow>(
        `SELECT * FROM ${this.dispatchTable} WHERE idempotency_key = ? OR id = ? LIMIT 1`,
        [validatedReceipt.idempotencyKey, validatedReceipt.operationId],
      );
      if (!existing) {
        const ret = { ...validatedReceipt };
        (ret as unknown as Record<string, unknown>).applied = false;
        return ret;
      }
      const ret = mapPowerSyncOutboxToReceipt(existing);
      (ret as unknown as Record<string, unknown>).applied = false;
      return ret;
    });
  }

  async queryReceipts(
    identityId: string,
    options?: number | { limit?: number; lastCursor?: string; since?: string; status?: string },
  ): Promise<BusinessOperationReceipt[]> {
    await this.ensureTablesExist();
    if (!identityId) {
      throw new Error('identityId is required');
    }
    const limit = typeof options === 'number' ? options : (options?.limit ?? 50);
    const lastCursor =
      typeof options === 'object' ? (options?.lastCursor ?? options?.since) : undefined;
    const status = typeof options === 'object' ? options?.status : undefined;

    const whereClauses: string[] = ['identity_id = ?'];
    const params: unknown[] = [identityId];

    if (status) {
      whereClauses.push('status = ?');
      params.push(status);
    }

    const updatedExpr = sqliteIsoInstantMsExpr('updated_at');
    let orderBy = `ORDER BY ${updatedExpr} DESC, id DESC`;

    if (lastCursor) {
      const { cursorTs, cursorId, valid } = decodeReceiptCursor(lastCursor);
      if (valid && cursorTs.getTime() >= 0) {
        const cursorMs = cursorTs.getTime();
        if (cursorId) {
          whereClauses.push(`(${updatedExpr} > ? OR (${updatedExpr} = ? AND id > ?))`);
          params.push(cursorMs, cursorMs, cursorId);
        } else if (cursorMs > 0) {
          whereClauses.push(`${updatedExpr} > ?`);
          params.push(cursorMs);
        }
        orderBy = `ORDER BY ${updatedExpr} ASC, id ASC`;
      }
    }

    params.push(limit);
    const sql = `SELECT * FROM ${this.dispatchTable} WHERE ${whereClauses.join(' AND ')} ${orderBy} LIMIT ?`;
    const rows = await this.db.getAll<PowerSyncOutboxRow>(sql, params);
    return rows.map(mapPowerSyncOutboxToReceipt);
  }

  async queryDeadLetters(identityId: string): Promise<BusinessOperationReceipt[]> {
    await this.ensureTablesExist();
    if (!identityId) {
      throw new Error('identityId is required');
    }
    const rows = await this.db.getAll<PowerSyncOutboxRow>(
      `SELECT * FROM ${this.dispatchTable} WHERE identity_id = ? AND status = 'dead_letter' ORDER BY ${sqliteIsoInstantMsExpr('updated_at')} DESC`,
      [identityId],
    );
    return rows.map(mapPowerSyncOutboxToReceipt);
  }

  async replayDeadLetter(params: {
    identityId: string;
    operationId: string;
  }): Promise<BusinessOperationReceipt> {
    await this.ensureTablesExist();
    const { identityId, operationId } = params;
    const nowMs = Date.now();
    const nowIso = encodeIsoInstant(nowMs);
    const leaseExpr = sqliteIsoInstantMsExpr('lease_expires_at');

    return this.db.writeTransaction(async (tx) => {
      const existing = await tx.getOptional<PowerSyncOutboxRow>(
        `SELECT * FROM ${this.dispatchTable} WHERE id = ? AND identity_id = ? AND status = 'dead_letter' LIMIT 1`,
        [operationId, identityId],
      );

      if (!existing) {
        throw new Error(
          `Dead letter notification outbox not found for operationId '${operationId}' and identityId '${identityId}'`,
        );
      }

      const nextRetryIso = encodeIsoInstant(nowMs - 1000);

      const eligible = await tx.getOptional(
        `SELECT id FROM ${this.dispatchTable}
        WHERE id = ?
          AND identity_id = ?
          AND status = 'dead_letter'
          AND (lease_expires_at IS NULL OR ${leaseExpr} < ?)`,
        [existing.id, identityId, nowMs],
      );
      if (eligible) {
        await tx.execute(
          `UPDATE ${this.dispatchTable}
          SET status = 'retryable',
              next_retry_at = ?,
              dead_letter_at = NULL,
              owner_token = NULL,
              claim_id = NULL,
              lease_expires_at = NULL,
              fencing_token = fencing_token + 1,
              updated_at = ?
        WHERE id = ?
          AND identity_id = ?
          AND status = 'dead_letter'
          AND (lease_expires_at IS NULL OR ${leaseExpr} < ?)`,
          [nextRetryIso, nowIso, existing.id, identityId, nowMs],
        );
      } else {
        const current = await tx.getOptional<PowerSyncOutboxRow>(
          `SELECT * FROM ${this.dispatchTable} WHERE id = ? LIMIT 1`,
          [existing.id],
        );
        if (current) {
          return mapPowerSyncOutboxToReceipt(current);
        }
        throw new Error(`Replay dead letter failed for operationId '${operationId}'`);
      }

      const updated = await tx.get<PowerSyncOutboxRow>(
        `SELECT * FROM ${this.dispatchTable} WHERE id = ? LIMIT 1`,
        [existing.id],
      );
      return mapPowerSyncOutboxToReceipt(updated);
    });
  }

  /**
   * Claim canonical cross-module `notification.requested` rows from the shared outbox_messages table.
   *
   * Backoff semantics are unified with the Prisma shared outbox (OutboxMessage.availableAt):
   * `next_retry_at` is the single availability column. retryable/running rows are only
   * claimable once `next_retry_at <= now`; on claim it is set to the lease deadline so the
   * row is not reclaimable while the lease is live. `lease_expires_at` remains the exclusive
   * fencing deadline. There is NO second `next_available_at`/`available_at` column.
   */
  async claimSharedOutboxIntents(input: {
    ownerToken: string;
    leaseDurationMs?: number;
    limit?: number;
  }): Promise<Array<import('@memoflow/database').OutboxMessage>> {
    await this.ensureTablesExist();
    const nowMs = Date.now();
    const nowIso = encodeIsoInstant(nowMs);
    const leaseDurationMs = input.leaseDurationMs ?? 30000;
    const limit = input.limit ?? 50;
    const leaseExpiresAtIso = encodeIsoInstant(nowMs + leaseDurationMs);
    const leaseExpr = sqliteIsoInstantMsExpr('lease_expires_at');
    const nextRetryExpr = sqliteIsoInstantMsExpr('next_retry_at');

    const candidates = await this.db.getAll<PowerSyncSharedOutboxRow>(
      `SELECT * FROM ${this.requestedTable}
        WHERE message_type = 'notification.requested'
          AND (lease_expires_at IS NULL OR ${leaseExpr} < ?)
          AND (
            status = 'pending'
            OR (status = 'retryable' AND (next_retry_at IS NULL OR ${nextRetryExpr} <= ?))
            OR (status = 'running' AND (next_retry_at IS NULL OR ${nextRetryExpr} <= ?))
          )
        ORDER BY ${sqliteIsoInstantMsExpr('created_at')} ASC
        LIMIT ?`,
      [nowMs, nowMs, nowMs, limit],
    );

    const claimed: Array<import('@memoflow/database').OutboxMessage> = [];

    for (const candidate of candidates) {
      const newClaimId = randomUUID();
      const newFencingToken = (candidate.fencing_token || 0) + 1;

      const result = await this.db.execute(
        `UPDATE ${this.requestedTable}
            SET status = 'running',
                attempts = attempts + 1,
                dispatched_at = ?,
                next_retry_at = ?,
                owner_token = ?,
                claim_id = ?,
                fencing_token = ?,
                lease_expires_at = ?,
                updated_at = ?
          WHERE id = ?
            AND status = ?
            AND attempts = ?
            AND (lease_expires_at IS NULL OR ${leaseExpr} < ?)`,
        [
          nowIso,
          leaseExpiresAtIso,
          input.ownerToken,
          newClaimId,
          newFencingToken,
          leaseExpiresAtIso,
          nowIso,
          candidate.id,
          candidate.status,
          candidate.attempts,
          nowMs,
        ],
      );

      if (result.rowsAffected === 1) {
        const updated = await this.db.get<PowerSyncSharedOutboxRow>(
          `SELECT * FROM ${this.requestedTable} WHERE id = ? LIMIT 1`,
          [candidate.id],
        );
        claimed.push(mapPowerSyncSharedOutboxToOutboxMessage(updated));
      }
    }

    return claimed;
  }

  /**
   * Update shared outbox_messages status after delivery processing.
   *
   * Conditional write: the row is only transitioned when it is still owned by the
   * caller's lease (`ownerToken` + `claimId` + `fencingToken` match) and still
   * `running`. If the lease was lost or the row was re-claimed by another worker,
   * nothing is overwritten and a `'conflict'` marker is returned. The lease is
   * released on a successful transition.
   *
   * `next_retry_at` carries the backoff deadline (Prisma `availableAt` semantics):
   * retryable rows become claimable again after it; terminal rows get `now`.
   */
  async updateSharedOutboxStatus(
    id: string,
    status: 'succeeded' | 'retryable' | 'dead_letter',
    errorMsg?: string | null,
    nextAvailableAt?: Date | null,
    lease?: { ownerToken: string; claimId: string; fencingToken: number } | null,
  ): Promise<'ok' | 'conflict'> {
    await this.ensureTablesExist();
    if (!lease) {
      return 'conflict';
    }
    const nowIso = new Date().toISOString();
    const availableAtIso = nextAvailableAt ? nextAvailableAt.toISOString() : nowIso;

    const result = await this.db.execute(
      `UPDATE ${this.requestedTable}
          SET status = ?,
              last_error = ?,
              next_retry_at = ?,
              dispatched_at = ?,
              owner_token = NULL,
              claim_id = NULL,
              lease_expires_at = NULL,
              updated_at = ?
        WHERE id = ?
          AND status = 'running'
          AND owner_token = ?
          AND claim_id = ?
          AND fencing_token = ?`,
      [
        status,
        errorMsg ?? null,
        availableAtIso,
        status === 'succeeded' ? nowIso : null,
        nowIso,
        id,
        lease.ownerToken,
        lease.claimId,
        lease.fencingToken,
      ],
    );

    return result.rowsAffected === 1 ? 'ok' : 'conflict';
  }

  idempotencyKeyFor(identityId: string, occurrenceKey: string): string {
    return buildIdempotencyKeyString({ identityId, source: 'notification', occurrenceKey });
  }

  async saveAck(
    idempotencyKey: string,
    record: import('../../powersync').DesktopTransportAckRecord,
  ): Promise<void> {
    const { PowerSyncDesktopTransportAckStore } = await import('../../powersync');
    const store = new PowerSyncDesktopTransportAckStore(this.db);
    await store.saveAck(idempotencyKey, record);
  }

  async getAck(
    idempotencyKey: string,
  ): Promise<import('../../powersync').DesktopTransportAckRecord | null> {
    const { PowerSyncDesktopTransportAckStore } = await import('../../powersync');
    const store = new PowerSyncDesktopTransportAckStore(this.db);
    return store.getAck(idempotencyKey);
  }
}
