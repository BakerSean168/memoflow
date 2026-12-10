import type { CrudTransaction } from '@powersync/common';
import { isRecord } from '@memoflow/utils/shared';

/**
 * Local-only tables whose queued rows are never uploaded. They must not count
 * as sync debt: they are purged when a Profile is promoted to sync mode and
 * deleting them loses nothing the server could hold.
 */
export const NON_SYNCABLE_LOCAL_CRUD_TABLES = [
  'accounts',
  'ai_provider_configs',
  'ai_provider_onboarding_sessions',
  'ai_provider_secrets',
  'ai_local_agent_connections',
  'ai_local_conversations',
  'ai_local_conversation_items',
  'ai_local_mcp_clients',
  'ai_local_gateway_audit',
  'task_goal_outbox',
] as const;

export interface CrudQueueCountReader {
  get<R>(sql: string, parameters?: unknown[]): Promise<R>;
}

/** Syncable CRUD rows still waiting for upload (download-only health misses these). */
export async function countPendingSyncableCrud(read: CrudQueueCountReader): Promise<number> {
  const placeholders = NON_SYNCABLE_LOCAL_CRUD_TABLES.map(() => '?').join(', ');
  const row = await read.get<{ count: number }>(
    `SELECT COUNT(*) as count
     FROM ps_crud
     WHERE json_extract(data, '$.type') NOT IN (${placeholders})`,
    [...NON_SYNCABLE_LOCAL_CRUD_TABLES],
  );
  return typeof row?.count === 'number' && Number.isFinite(row.count) ? row.count : 0;
}

export interface SerializedCrudOperation extends Record<string, unknown> {
  op: 'PUT' | 'PATCH' | 'DELETE';
  type: string;
  id: string;
}

function assertSerializedCrudOperation(value: unknown): asserts value is SerializedCrudOperation {
  if (!isRecord(value)) {
    throw new Error('PowerSync CRUD entry serialized to a non-object value');
  }

  if (value.op !== 'PUT' && value.op !== 'PATCH' && value.op !== 'DELETE') {
    throw new Error('PowerSync CRUD entry serialized with an unsupported operation');
  }
  if (typeof value.type !== 'string' || value.type.length === 0) {
    throw new Error('PowerSync CRUD entry serialized without a table type');
  }
  if (typeof value.id !== 'string' || value.id.length === 0) {
    throw new Error('PowerSync CRUD entry serialized without a row id');
  }
}

export function serializeCrudTransaction(transaction: CrudTransaction): SerializedCrudOperation[] {
  return transaction.crud.map((entry) => {
    const value = entry.toJSON();
    assertSerializedCrudOperation(value);
    return value;
  });
}
