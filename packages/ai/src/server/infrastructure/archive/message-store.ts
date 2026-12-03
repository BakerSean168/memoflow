import type { Prisma } from '@memoflow/database';
import { nextHistoryTimestamp } from '../../../shared/history-order';

/**
 * Read/write access to the retained transcript archive tables.
 *
 * The tables are the historical transcript archive written by the retired
 * built-in runtime. They are read for Profile export/readback and written only
 * by the Profile import transaction; no execution runtime depends on them.
 */

/** Prisma client or transaction: both expose unsafe positional SQL. */
export type AiMessageSqlClient = Pick<
  Prisma.TransactionClient,
  '$queryRawUnsafe' | '$executeRawUnsafe'
>;

/**
 * Positional-SQL seam shared by the archive reader and Prisma transactions.
 */
export interface SqlExecutor {
  query<T>(sql: string, params?: readonly unknown[]): Promise<T[]>;
  execute(sql: string, params?: readonly unknown[]): Promise<number>;
}

export interface MessageStoreTables {
  readonly messages: string;
  readonly threads: string;
}

/** Batch callers pass raw text content. */
export interface BatchMessage {
  readonly id: string;
  readonly content: string;
  readonly role: string;
  readonly type: string;
  /** Requested wall-clock time in epoch milliseconds. */
  readonly createdAt: number;
}

export interface BatchWriteResult {
  readonly written: number;
  readonly messages: readonly { readonly id: string; readonly createdAt: Date }[];
}

export interface AiThreadInsert {
  readonly id: string;
  readonly resourceId: string;
  readonly title: string;
  /** Retained thread metadata is always the empty object for imported threads. */
  readonly metadata: string;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface AiStoredThreadRow {
  readonly id: string;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface AiStoredMessageRow {
  readonly id: string;
  readonly role: string;
  readonly type: string;
  readonly content: string;
  readonly createdAt: Date;
}

/**
 * Raw-SQL access to the retained transcript archive. Read methods are shared by
 * the export reader and the commit-time readback; write methods delegate to the
 * shared import invariants.
 */
export interface AiMessageStore {
  readThread(id: string): Promise<{ readonly id: string; readonly resourceId: string } | null>;
  insertThread(input: AiThreadInsert): Promise<void>;
  writeMessages(input: {
    readonly threadId: string;
    readonly resourceId: string;
    readonly messages: readonly BatchMessage[];
  }): Promise<number>;
  readThreadMessages(threadId: string): Promise<AiStoredMessageRow[]>;
  readConversationName(identityId: string, id: string): Promise<string | null>;
  listOwnedThreadIds(identityId: string): Promise<string[]>;
  listLiveThreads(identityId: string): Promise<AiStoredThreadRow[]>;
}

const TABLES: MessageStoreTables = {
  messages: 'mastra.mastra_messages',
  threads: 'mastra.mastra_threads',
};

interface ExistingMessageRow {
  readonly id: string;
  readonly thread_id: string;
  readonly resourceId: string;
  readonly createdAt: Date;
}

export function timestampExpression(column: 'createdAt' | 'updatedAt', alias = ''): string {
  return `COALESCE(${alias}"${column}Z", ${alias}"${column}" AT TIME ZONE 'UTC')`;
}

export function createdAtExpression(alias = ''): string {
  return timestampExpression('createdAt', alias);
}

const CREATED_AT = createdAtExpression();
const MESSAGE_CREATED_AT = createdAtExpression();

/**
 * Import invariant: thread exists and owns every message's resource; existing
 * messages may not change thread/resource, and their clock is kept; a first
 * insert gets `max(requested, threadLatest + 1)`.
 */
export async function writeMessagesBatchWithInvariants(
  executor: SqlExecutor,
  tables: MessageStoreTables,
  threadId: string,
  resourceId: string,
  messages: readonly BatchMessage[],
): Promise<BatchWriteResult> {
  if (!messages.length) return { written: 0, messages: [] };

  const ids = messages.map((message) => message.id);
  if (new Set(ids).size !== ids.length) throw new Error('Duplicate message id in batch');

  const [thread] = await executor.query<{ id: string; resourceId: string }>(
    `SELECT id, "resourceId" FROM ${tables.threads} WHERE id=$1 FOR UPDATE`,
    [threadId],
  );
  if (!thread || thread.resourceId !== resourceId) {
    throw new Error('Message thread is unavailable');
  }

  const existing = await executor.query<ExistingMessageRow>(
    `SELECT id, thread_id, "resourceId", ${CREATED_AT} AS "createdAt"
      FROM ${tables.messages}
      WHERE id IN (SELECT jsonb_array_elements_text($1::jsonb))`,
    [JSON.stringify(ids)],
  );
  const existingById = new Map(existing.map((row) => [row.id, row]));
  for (const row of existing) {
    if (row.thread_id !== threadId || row.resourceId !== resourceId) {
      throw new Error('Message scope cannot change');
    }
  }

  const [latestRow] = await executor.query<{ latest: Date | null }>(
    `SELECT MAX(${CREATED_AT}) AS latest FROM ${tables.messages} WHERE thread_id=$1`,
    [threadId],
  );
  let latest = latestRow?.latest?.getTime() ?? null;

  const rows = messages.map((message) => {
    const current = existingById.get(message.id);
    const createdAt =
      current?.createdAt.getTime() ?? nextHistoryTimestamp(message.createdAt, latest);
    if (!current) latest = createdAt;
    return {
      id: message.id,
      thread_id: threadId,
      content: message.content,
      role: message.role,
      type: message.type,
      createdAt: new Date(createdAt).toISOString(),
      resourceId,
    };
  });

  const written = await executor.query<{ written: number }>(
    `INSERT INTO ${tables.messages} AS current (id, thread_id, content, role, type, "createdAt", "createdAtZ", "resourceId")
      SELECT r.id, r.thread_id, r.content, r.role, r.type, r."createdAt"::timestamp, r."createdAt"::timestamptz, r."resourceId"
      FROM jsonb_to_recordset($1::jsonb) AS r(id text, thread_id text, content text, role text, type text, "createdAt" text, "resourceId" text)
      ON CONFLICT(id) DO UPDATE SET content=EXCLUDED.content, role=EXCLUDED.role, type=EXCLUDED.type
      WHERE current.thread_id=EXCLUDED.thread_id AND current."resourceId"=EXCLUDED."resourceId"
      RETURNING 1 AS written`,
    [JSON.stringify(rows)],
  );
  if (written.length !== messages.length) throw new Error('Message scope cannot change');

  await touchThreads(executor, tables, [threadId]);
  return {
    written: written.length,
    messages: rows.map((row) => ({ id: row.id, createdAt: new Date(row.createdAt) })),
  };
}

async function touchThreads(
  executor: SqlExecutor,
  tables: MessageStoreTables,
  threadIds: readonly string[],
): Promise<void> {
  for (const threadId of new Set(threadIds)) {
    const now = new Date().toISOString();
    await executor.execute(
      `UPDATE ${tables.threads} SET "updatedAt"=$1, "updatedAtZ"=$2 WHERE id=$3`,
      [now, now, threadId],
    );
  }
}

export function createAiMessageStore(client: AiMessageSqlClient): AiMessageStore {
  const executor: SqlExecutor = {
    query: <T>(sql: string, params: readonly unknown[] = []) =>
      client.$queryRawUnsafe<T[]>(sql, ...params),
    execute: (sql: string, params: readonly unknown[] = []) =>
      client.$executeRawUnsafe(sql, ...params),
  };

  return {
    async readThread(id) {
      const [row] = await executor.query<{ id: string; resourceId: string }>(
        `SELECT id, "resourceId" FROM ${TABLES.threads} WHERE id=$1`,
        [id],
      );
      return row ?? null;
    },

    async insertThread(input) {
      const createdAt = new Date(input.createdAt).toISOString();
      const updatedAt = new Date(input.updatedAt).toISOString();
      await executor.execute(
        `INSERT INTO ${TABLES.threads} (id, "resourceId", title, metadata, "createdAt", "createdAtZ", "updatedAt", "updatedAtZ")
          VALUES ($1,$2,$3,$4::jsonb,$5::timestamp,$5::timestamptz,$6::timestamp,$6::timestamptz)`,
        [input.id, input.resourceId, input.title, input.metadata, createdAt, updatedAt],
      );
    },

    async writeMessages({ threadId, resourceId, messages }) {
      const result = await writeMessagesBatchWithInvariants(
        executor,
        TABLES,
        threadId,
        resourceId,
        messages,
      );
      return result.written;
    },

    async readThreadMessages(threadId) {
      return executor.query<AiStoredMessageRow>(
        `SELECT id, role, type, content, ${MESSAGE_CREATED_AT} AS "createdAt"
          FROM ${TABLES.messages}
          WHERE thread_id=$1
          ORDER BY ${MESSAGE_CREATED_AT}, id`,
        [threadId],
      );
    },

    async readConversationName(identityId, id) {
      const [row] = await executor.query<{ name: string }>(
        `SELECT name FROM public.ai_conversations
          WHERE id=$1 AND identity_id=$2 AND deleted_at IS NULL`,
        [id, identityId],
      );
      return row?.name ?? null;
    },

    async listOwnedThreadIds(identityId) {
      const rows = await executor.query<{ id: string }>(
        `SELECT id FROM ${TABLES.threads} WHERE "resourceId"=$1 ORDER BY id`,
        [identityId],
      );
      return rows.map((row) => row.id);
    },

    // Thread rows project only columns present in every environment's schema;
    // name and timestamps are authoritative on the ai_conversations shell.
    async listLiveThreads(identityId) {
      return executor.query<AiStoredThreadRow>(
        `SELECT t.id,
            c.created_at AS "createdAt",
            c.updated_at AS "updatedAt"
          FROM ${TABLES.threads} t
          JOIN public.ai_conversations c
            ON c.id = t.id AND c.identity_id = t."resourceId"
          WHERE t."resourceId"=$1 AND c.deleted_at IS NULL
          ORDER BY t.id`,
        [identityId],
      );
    },
  };
}
