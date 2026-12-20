import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { IElectronDatabase, IElectronDatabaseTransaction } from '@memoflow/desktop-contracts';
import {
  LocalAgentConnectionInputSchema,
  LocalAgentConnectionSchema,
  type LocalAgentConnectionInput,
  type LocalAgentConnection,
} from '@memoflow/ai-contracts';
import { LocalAgentError } from '../../../../shared/local-agent-error';

const rowSchema = z.object({ record_json: z.string() });
type LocalTable = 'ai_local_agent_connections';

function decode<T>(row: unknown, schema: z.ZodType<T>): T {
  return schema.parse(JSON.parse(rowSchema.parse(row).record_json));
}
/** Profile-scoped local records. Native checkpoints and credentials are never copied here. */
export class LocalAgentRepository {
  constructor(private readonly db: IElectronDatabase) {}

  private async read<T>(
    table: LocalTable,
    owner: string,
    id: string,
    schema: z.ZodType<T>,
    tx: IElectronDatabaseTransaction = this.db,
  ): Promise<T> {
    const row = await tx.getOptional<unknown>(
      `SELECT record_json FROM ${table} WHERE id = ? AND identity_id = ?`,
      [id, owner],
    );
    if (!row) throw new LocalAgentError('NOT_FOUND');
    return decode(row, schema);
  }

  async listConnections(owner: string): Promise<LocalAgentConnection[]> {
    const rows = await this.db.getAll<unknown>(
      'SELECT record_json FROM ai_local_agent_connections WHERE identity_id = ? ORDER BY id LIMIT 100',
      [owner],
    );
    return rows.map((row) => decode(row, LocalAgentConnectionSchema));
  }
  getConnection(
    owner: string,
    id: string,
    tx?: IElectronDatabaseTransaction,
  ): Promise<LocalAgentConnection> {
    return this.read('ai_local_agent_connections', owner, id, LocalAgentConnectionSchema, tx);
  }
  async createConnection(
    owner: string,
    input: LocalAgentConnectionInput,
  ): Promise<LocalAgentConnection> {
    const now = Date.now();
    const connection = LocalAgentConnectionSchema.parse({
      ...LocalAgentConnectionInputSchema.parse(input),
      id: randomUUID(),
      revision: 1,
      createdAt: now,
      updatedAt: now,
    });
    await this.db.writeTransaction(async (tx) => {
      await this.assertUniqueSlug(tx, owner, connection.instanceSlug);
      await tx.execute(
        'INSERT INTO ai_local_agent_connections (id, identity_id, record_json) VALUES (?, ?, ?)',
        [connection.id, owner, JSON.stringify(connection)],
      );
    });
    return connection;
  }
  private async assertUniqueSlug(
    tx: IElectronDatabaseTransaction,
    owner: string,
    slug?: string,
    exceptId?: string,
  ): Promise<void> {
    if (!slug) return;
    const rows = await tx.getAll<unknown>(
      'SELECT record_json FROM ai_local_agent_connections WHERE identity_id = ?',
      [owner],
    );
    if (
      rows.some((row) => {
        const item = decode(row, LocalAgentConnectionSchema);
        return item.id !== exceptId && item.instanceSlug === slug;
      })
    )
      throw new LocalAgentError('CONFLICT');
  }
  async updateConnection(
    owner: string,
    id: string,
    expectedRevision: number,
    input: LocalAgentConnectionInput,
  ): Promise<LocalAgentConnection> {
    const parsed = LocalAgentConnectionInputSchema.parse(input);
    return this.db.writeTransaction(async (tx) => {
      const previous = await this.read(
        'ai_local_agent_connections',
        owner,
        id,
        LocalAgentConnectionSchema,
        tx,
      );
      if (previous.revision !== expectedRevision) throw new LocalAgentError('CONFLICT');
      if (
        previous.instanceSlug &&
        parsed.instanceSlug &&
        previous.instanceSlug !== parsed.instanceSlug
      )
        throw new LocalAgentError('CONFLICT');
      const instanceSlug = previous.instanceSlug ?? parsed.instanceSlug;
      await this.assertUniqueSlug(tx, owner, instanceSlug, id);
      const next = LocalAgentConnectionSchema.parse({
        ...previous,
        ...parsed,
        homePath: parsed.homePath,
        wslDistribution: parsed.wslDistribution,
        // Clearing is explicit: an omitted launch keeps the saved one, an absent
        // one on a custom Agent removes it (the credential is revoked separately).
        acpLaunch: parsed.acpLaunch,
        instanceSlug,
        accentColor: parsed.accentColor ?? previous.accentColor,
        revision: previous.revision + 1,
        updatedAt: Date.now(),
      });
      await tx.execute(
        'UPDATE ai_local_agent_connections SET record_json = ? WHERE id = ? AND identity_id = ?',
        [JSON.stringify(next), id, owner],
      );
      return next;
    });
  }
  async deleteConnection(owner: string, id: string, expectedRevision?: number): Promise<void> {
    await this.db.writeTransaction(async (tx) => {
      const connection = await this.getConnection(owner, id, tx);
      if (expectedRevision !== undefined && connection.revision !== expectedRevision)
        throw new LocalAgentError('CONFLICT');
      await tx.execute('DELETE FROM ai_local_agent_connections WHERE id = ? AND identity_id = ?', [
        id,
        owner,
      ]);
    });
  }
}
