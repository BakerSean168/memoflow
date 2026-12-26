/**
 * Mobile device-local reminder notification port (#1689 F5-c).
 *
 * Adapts the existing Notification `requestedWriter` and storage scope
 * (`shared` on current mobile composeNotification, or `routine-local` /
 * `desktop-local` when opted in) into a `DesktopLocalNotificationPort` without
 * introducing a second worker or changing PowerSync schema.
 *
 * Guarantees:
 * - Same-transaction enqueue via caller-supplied `txClient`
 * - Idempotency across existing requests (including cancelled/revoked),
 *   existing Notification Facts (including after restart/recompute), and
 *   soft-deleted Facts
 * - Scope-consistent atomic revocation of pending/running/retryable requested
 *   rows, pending/running/retryable dispatch rows, and live Facts
 */

import type { IElectronDatabase, IElectronDatabaseTransaction } from '@memoflow/desktop-contracts';
import {
  type DesktopLocalNotificationPort,
  NotificationRequestedOutboxInputSchema,
  type NotificationRequestedOutboxInput,
  type NotificationRequestedWriterPort,
} from '@memoflow/notification-contracts';
import {
  assertValidBusinessOperationReceipt,
  parseIdempotencyKeyString,
  type BusinessOperationReceipt,
} from '@memoflow/reliable-messaging-contracts';
import {
  decodeIsoInstant,
  decodeNullableIsoInstant,
  encodeIsoInstant,
  encodeNullableIsoInstant,
} from '@memoflow/time';
import { NotificationRequestedPowerSyncWriterAdapter } from './notification-requested-writer.powersync.adapter';
import type { PowerSyncSharedOutboxRow } from './power-sync-notification-reliable.adapter';

export type MobileReminderNotificationScope = 'shared' | 'routine-local' | 'desktop-local';

export interface CreateMobileReminderNotificationPortOptions {
  /** Storage scope matching the active Notification repositories. Defaults to `'shared'`. */
  readonly scope?: MobileReminderNotificationScope;
  /** Existing Notification repository `requestedWriter` to reuse (no second worker). */
  readonly requestedWriter?: NotificationRequestedWriterPort;
}

interface ScopedNotificationTables {
  readonly requested: string;
  readonly facts: string;
  readonly dispatches: string;
}

interface ExistingFactRow {
  id: string;
  identity_id: string;
  idempotency_key: string;
  correlation_id: string | null;
  causation_id: string | null;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

function tablesForScope(scope: MobileReminderNotificationScope): ScopedNotificationTables {
  return scope !== 'shared'
    ? {
        requested: 'routine_local_notification_requested_outbox',
        facts: 'routine_local_notifications',
        dispatches: 'routine_local_notification_dispatch_outbox',
      }
    : {
        requested: 'outbox_messages',
        facts: 'notifications',
        dispatches: 'notification_dispatch_outbox',
      };
}

function assertTxClient(
  txClient: unknown,
  options: { requireGetAll: boolean; message: string },
): IElectronDatabaseTransaction {
  if (
    typeof txClient !== 'object' ||
    txClient === null ||
    !('execute' in txClient) ||
    !('getOptional' in txClient) ||
    (options.requireGetAll && !('getAll' in txClient))
  ) {
    throw new TypeError(options.message);
  }
  return txClient as IElectronDatabaseTransaction;
}

async function hasRelation(
  client: Pick<IElectronDatabaseTransaction, 'getOptional'>,
  name: string,
): Promise<boolean> {
  const row = await client.getOptional<{ present: number }>(
    `SELECT 1 AS present FROM sqlite_master WHERE type IN ('table', 'view') AND name = ? LIMIT 1`,
    [name],
  );
  return row !== null;
}

function escapeLikePattern(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_');
}

function matchesReminderKeyOrVariant(
  baseIdempotencyKey: string,
  parsedBase: ReturnType<typeof parseIdempotencyKeyString>,
  candidateKey: string,
): boolean {
  if (candidateKey === baseIdempotencyKey) return true;
  if (
    candidateKey.startsWith(`${baseIdempotencyKey}:retry:`) ||
    candidateKey.startsWith(`${baseIdempotencyKey}:snooze:`)
  ) {
    return true;
  }
  if (!parsedBase) return false;
  const parsedCandidate = parseIdempotencyKeyString(candidateKey);
  if (!parsedCandidate) return false;
  return (
    parsedCandidate.identityId === parsedBase.identityId &&
    parsedCandidate.source === parsedBase.source &&
    (parsedCandidate.occurrenceKey.startsWith(`${parsedBase.occurrenceKey}:retry:`) ||
      parsedCandidate.occurrenceKey.startsWith(`${parsedBase.occurrenceKey}:snooze:`))
  );
}

async function findMatchingKeys<T extends { id: string; idempotency_key: string | null }>(
  tx: IElectronDatabaseTransaction,
  table: string,
  identityId: string,
  idempotencyKey: string,
  extraWhere = '',
): Promise<T[]> {
  const escaped = escapeLikePattern(idempotencyKey);
  const retryPattern = `${escaped}:retry:%`;
  const snoozePattern = `${escaped}:snooze:%`;
  const parsedBase = parseIdempotencyKeyString(idempotencyKey);
  const whereClause = extraWhere ? ` AND ${extraWhere}` : '';
  const rows = await tx.getAll<T>(
    parsedBase
      ? `SELECT id, idempotency_key FROM ${table}
          WHERE identity_id = ?${whereClause}
            AND (
              idempotency_key = ?
              OR idempotency_key LIKE ? ESCAPE '\\'
              OR idempotency_key LIKE ? ESCAPE '\\'
              OR idempotency_key LIKE '%:retry:%'
              OR idempotency_key LIKE '%:snooze:%'
            )`
      : `SELECT id, idempotency_key FROM ${table}
          WHERE identity_id = ?${whereClause}
            AND (
              idempotency_key = ?
              OR idempotency_key LIKE ? ESCAPE '\\'
              OR idempotency_key LIKE ? ESCAPE '\\'
            )`,
    [identityId, idempotencyKey, retryPattern, snoozePattern],
  );
  return rows.filter(
    (row) =>
      typeof row.idempotency_key === 'string' &&
      matchesReminderKeyOrVariant(idempotencyKey, parsedBase, row.idempotency_key),
  );
}

function mapOutboxRowToReceipt(row: PowerSyncSharedOutboxRow): BusinessOperationReceipt {
  const key = parseIdempotencyKeyString(row.idempotency_key ?? '');
  const status = row.status;
  const terminal = ['succeeded', 'skipped', 'failed', 'cancelled'].includes(status);
  return assertValidBusinessOperationReceipt({
    schemaVersion: 1,
    operationId: row.id,
    identityId: row.identity_id ?? key?.identityId,
    source: key?.source ?? 'notification',
    occurrenceKey: key?.occurrenceKey ?? row.id,
    idempotencyKey: row.idempotency_key,
    status,
    attempt: Number(row.attempts ?? 0),
    lease:
      status === 'running' && row.owner_token && row.claim_id && row.lease_expires_at
        ? {
            schemaVersion: 1,
            resourceKey: `${key?.source ?? 'notification'}:${row.identity_id}:${key?.occurrenceKey ?? row.id}`,
            ownerToken: row.owner_token,
            claimId: row.claim_id,
            fencingToken: Number(row.fencing_token ?? 0),
            expiresAt: encodeIsoInstant(decodeIsoInstant(row.lease_expires_at)),
            lastHeartbeatAt: encodeNullableIsoInstant(
              decodeNullableIsoInstant(row.last_heartbeat_at),
            ),
            heartbeatIntervalMs: null,
          }
        : null,
    lastError: ['succeeded', 'skipped'].includes(status) ? null : (row.last_error ?? null),
    nextRetryAt:
      status === 'retryable' && row.next_retry_at
        ? encodeIsoInstant(decodeIsoInstant(row.next_retry_at))
        : null,
    deadLetterAt:
      status === 'dead_letter' ? encodeIsoInstant(decodeIsoInstant(row.updated_at)) : null,
    correlationId: row.correlation_id ?? null,
    causationId: row.causation_id ?? null,
    attemptsHistory: [],
    createdAt: encodeIsoInstant(decodeIsoInstant(row.created_at)),
    updatedAt: encodeIsoInstant(decodeIsoInstant(row.updated_at)),
    finishedAt: terminal
      ? encodeIsoInstant(decodeIsoInstant(row.dispatched_at ?? row.updated_at))
      : null,
  });
}

function mapFactRowToReceipt(
  fact: ExistingFactRow,
  input: NotificationRequestedOutboxInput,
): BusinessOperationReceipt {
  const envelope = input.envelope;
  const createdAt = encodeIsoInstant(decodeIsoInstant(fact.created_at));
  const updatedAt = encodeIsoInstant(decodeIsoInstant(fact.updated_at));
  const deletedAt = decodeNullableIsoInstant(fact.deleted_at);
  return assertValidBusinessOperationReceipt({
    schemaVersion: 1,
    operationId: input.operationId,
    identityId: fact.identity_id,
    source: envelope.source,
    occurrenceKey: envelope.occurrenceKey,
    idempotencyKey: envelope.idempotencyKey,
    status: deletedAt !== null ? 'cancelled' : 'succeeded',
    attempt: 1,
    lease: null,
    lastError: null,
    nextRetryAt: null,
    deadLetterAt: null,
    correlationId: fact.correlation_id ?? envelope.correlationId ?? input.correlationId ?? null,
    causationId: fact.causation_id ?? envelope.causationId ?? input.causationId ?? null,
    attemptsHistory: [],
    createdAt,
    updatedAt,
    finishedAt: deletedAt !== null ? encodeIsoInstant(deletedAt) : updatedAt,
  });
}

/**
 * Revokes reminder state inside the caller's write transaction for the given
 * notification storage scope. Matches exact keys as well as `:retry:*` and
 * `:snooze:*` variants (including canonical length-prefixed `v1:` keys).
 */
export async function revokeScopedNotification(
  tx: IElectronDatabaseTransaction,
  input: { identityId: string; idempotencyKey: string; at: number },
  scope: MobileReminderNotificationScope = 'shared',
): Promise<string | null> {
  const { identityId, idempotencyKey } = input;
  const stamp = encodeIsoInstant(input.at);
  const tables = tablesForScope(scope);

  if (scope !== 'shared' || (await hasRelation(tx, tables.requested))) {
    const requestedRows = await findMatchingKeys<{ id: string; idempotency_key: string | null }>(
      tx,
      tables.requested,
      identityId,
      idempotencyKey,
      `status IN ('pending', 'running', 'retryable')`,
    );
    for (const row of requestedRows) {
      await tx.execute(
        `UPDATE ${tables.requested}
            SET status = 'cancelled',
                updated_at = ?,
                dispatched_at = ?,
                owner_token = NULL,
                claim_id = NULL,
                lease_expires_at = NULL
          WHERE id = ?
            AND identity_id = ?
            AND status IN ('pending', 'running', 'retryable')`,
        [stamp, stamp, row.id, identityId],
      );
    }
  }

  if (scope === 'shared' && !(await hasRelation(tx, tables.facts))) {
    return null;
  }
  const facts = await findMatchingKeys<{ id: string; idempotency_key: string }>(
    tx,
    tables.facts,
    identityId,
    idempotencyKey,
  );
  if (facts.length === 0) return null;

  const canCancelDispatches = scope !== 'shared' || (await hasRelation(tx, tables.dispatches));
  for (const fact of facts) {
    if (canCancelDispatches) {
      await tx.execute(
        `UPDATE ${tables.dispatches}
            SET status = 'cancelled',
                updated_at = ?,
                finished_at = ?,
                owner_token = NULL,
                claim_id = NULL,
                lease_expires_at = NULL
          WHERE identity_id = ?
            AND notification_id = ?
            AND status IN ('pending', 'running', 'retryable')`,
        [stamp, stamp, identityId, fact.id],
      );
    }
    await tx.execute(
      `UPDATE ${tables.facts}
          SET deleted_at = ?,
              updated_at = ?
        WHERE identity_id = ?
          AND id = ?
          AND deleted_at IS NULL`,
      [stamp, stamp, identityId, fact.id],
    );
  }
  return facts.find((fact) => fact.idempotency_key === idempotencyKey)?.id ?? facts[0]!.id;
}

/**
 * Creates a mobile reminder notification port that reuses the Notification
 * repository's existing `requestedWriter` and enforces scope-consistent
 * idempotency and atomic revocation.
 */
export function createMobileReminderNotificationPort(
  db: IElectronDatabase,
  options: CreateMobileReminderNotificationPortOptions = {},
): DesktopLocalNotificationPort {
  const scope = options.scope ?? 'shared';
  const tables = tablesForScope(scope);
  const requestedWriter =
    options.requestedWriter ?? new NotificationRequestedPowerSyncWriterAdapter(db, scope);

  return {
    async enqueueNotificationRequested(input, callOptions) {
      const validated = NotificationRequestedOutboxInputSchema.parse(input);
      if (scope === 'routine-local' && validated.envelope.source !== 'routine-local') {
        throw new TypeError('Routine-local notification storage requires a routine-local source.');
      }
      const client =
        callOptions?.txClient !== undefined
          ? assertTxClient(callOptions.txClient, {
              requireGetAll: false,
              message: 'Mobile reminder notification txClient must be an Electron transaction.',
            })
          : db;

      if (scope !== 'shared' || (await hasRelation(client, tables.requested))) {
        const existingRequest =
          (await client.getOptional<PowerSyncSharedOutboxRow>(
            `SELECT * FROM ${tables.requested} WHERE id = ? LIMIT 1`,
            [validated.operationId],
          )) ??
          (await client.getOptional<PowerSyncSharedOutboxRow>(
            `SELECT * FROM ${tables.requested} WHERE idempotency_key = ? LIMIT 1`,
            [validated.envelope.idempotencyKey],
          ));
        if (existingRequest) {
          if (
            existingRequest.identity_id &&
            existingRequest.identity_id !== validated.envelope.identityId
          ) {
            throw new Error(
              `[FAIL-CLOSED] Notification request ownership mismatch for '${validated.operationId}'.`,
            );
          }
          return mapOutboxRowToReceipt(existingRequest);
        }
      }

      if (scope !== 'shared' || (await hasRelation(client, tables.facts))) {
        const existingFact = await client.getOptional<ExistingFactRow>(
          `SELECT id, identity_id, idempotency_key, correlation_id, causation_id,
                  created_at, updated_at, deleted_at
             FROM ${tables.facts}
            WHERE identity_id = ? AND idempotency_key = ?
            LIMIT 1`,
          [validated.envelope.identityId, validated.envelope.idempotencyKey],
        );
        if (existingFact) {
          return mapFactRowToReceipt(existingFact, validated);
        }
      }

      return requestedWriter.enqueueNotificationRequested(validated, callOptions);
    },

    revoke(input, callOptions) {
      const tx = assertTxClient(callOptions.txClient, {
        requireGetAll: true,
        message: 'Mobile reminder notification revocation requires the Owner write transaction.',
      });
      return revokeScopedNotification(tx, input, scope);
    },
  };
}
