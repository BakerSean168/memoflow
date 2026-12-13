// Minimal structural port: the caller owns the serialized PowerSync transaction,
// its current authorization, the domain schema, and mutation receipt persistence.
interface DraftTransaction {
  getOptional<T>(sql: string, parameters: unknown[]): Promise<T | null>;
  getAll<T>(sql: string, parameters: unknown[]): Promise<T[]>;
  execute(sql: string, parameters: unknown[]): Promise<unknown>;
}

interface DraftRow {
  id: string;
  revision: number;
  status: 'pending' | 'discarded' | 'applied';
  input_json: string;
}

export interface AgentDraftReview {
  draftId: string;
  expectedRevision: number;
}

/** Immutable reviews: an idempotency key deduplicates retries, never identifies a review. */
export function createPowerSyncAgentDraftStore<T extends { idempotencyKey: string }>(
  kind: 'goal' | 'task',
  parse: (input: unknown) => T,
  Failure: new (code: string) => Error,
) {
  const table = kind === 'goal' ? 'goal_agent_drafts' : 'task_agent_drafts';
  return (tx: DraftTransaction, identityId: string, connectionId: string) => {
    if (!identityId || !connectionId) throw new Failure('FORBIDDEN');
    const scope = [identityId, connectionId];
    async function reviewed(review: AgentDraftReview) {
      const row = await tx.getOptional<DraftRow>(
        `SELECT id, revision, status, input_json FROM ${table} WHERE id = ? AND identity_id = ? AND connection_id = ?`,
        [review.draftId, ...scope],
      );
      if (!row) throw new Failure('NOT_FOUND');
      return row;
    }

    async function finish(
      row: DraftRow,
      expectedRevision: number,
      status: 'applied' | 'discarded',
    ) {
      if (row.status !== 'pending' || row.revision !== expectedRevision)
        throw new Failure('CONFLICT');
      // The read and transition are inside a single writer. A PowerSync view
      // reports zero affected rows even for a successful update.
      await tx.execute(
        `UPDATE ${table} SET status = ?, revision = revision + 1
          WHERE id = ? AND identity_id = ? AND connection_id = ? AND revision = ? AND status = 'pending'`,
        [status, row.id, ...scope, expectedRevision],
      );
    }

    return {
      async list() {
        const rows = await tx.getAll<DraftRow>(
          `SELECT id, revision, input_json FROM ${table}
           WHERE identity_id = ? AND connection_id = ? AND status = 'pending' ORDER BY id`,
          scope,
        );
        return rows.map((row) => ({
          draftId: row.id,
          revision: row.revision,
          input: parse(JSON.parse(row.input_json)),
        }));
      },

      async save(input: T) {
        const json = JSON.stringify(input);
        const prior = await tx.getOptional<DraftRow>(
          `SELECT id, revision, status, input_json FROM ${table}
           WHERE identity_id = ? AND connection_id = ? AND idempotency_key = ? AND status IN ('pending', 'applied')`,
          [...scope, input.idempotencyKey],
        );
        if (prior) {
          if (prior.input_json !== json) throw new Failure('CONFLICT');
          // A retry of the original save returns its original review, not a new approval.
          return {
            draftId: prior.id,
            revision: prior.status === 'applied' ? prior.revision - 1 : prior.revision,
          };
        }
        const draftId = globalThis.crypto.randomUUID();
        const revision = 1;
        await tx.execute(
          `INSERT INTO ${table} (id, identity_id, connection_id, idempotency_key, revision, status, input_json)
           VALUES (?, ?, ?, ?, ?, 'pending', ?)`,
          [draftId, ...scope, input.idempotencyKey, revision, json],
        );
        return { draftId, revision };
      },

      async discard(review: AgentDraftReview) {
        await finish(await reviewed(review), review.expectedRevision, 'discarded');
      },

      async consume(review: AgentDraftReview) {
        const row = await reviewed(review);
        const replayOnly = row.status === 'applied' && row.revision === review.expectedRevision + 1;
        if (!replayOnly) await finish(row, review.expectedRevision, 'applied');
        return { input: parse(JSON.parse(row.input_json)), replayOnly };
      },
    };
  };
}
