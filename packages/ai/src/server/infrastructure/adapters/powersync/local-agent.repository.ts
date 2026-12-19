import type { ArchivedTitleQuery } from '../../../domain/repositories/i-ai-conversation-repository';
import { sanitizeConversationTitle, nextConversationTitleVersion } from '@memoflow/ai-contracts';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { IElectronDatabase, IElectronDatabaseTransaction } from '@memoflow/desktop-contracts';
import {
  AssistantRuntimeMessageViewSchema,
  AssistantRuntimeChoiceSchema,
  type LocalAgentContextHandoff,
  type HandoffExpectation,
  type AssistantRuntimeChoice,
  LOCAL_AGENT_DEFAULT_EXECUTABLES,
  LocalAgentConnectionInputSchema,
  LocalAgentConnectionSchema,
  LocalAgentConversationCreateSchema,
  LocalAgentConversationSchema,
  type AssistantRuntimeMessageView,
  type LocalAgentConnectionInput,
  type LocalAgentConnection,
  type LocalAgentConversationCreate,
} from '@memoflow/ai-contracts';
import { nextHistoryTimestamp } from '../../../../shared/history-order';
import { nativeSessionTransition } from '../../../t3-engine/native-session-transition';
import type { LocalAgentRuntimeStore } from '../../../t3-engine/runtime-ports';
import { LocalAgentError } from '../../../../shared/local-agent-error';

const StoredConversationSchema = LocalAgentConversationSchema.extend({
  connectionFingerprint: z.string().min(1),
  historyOrderVersion: z.literal(1).optional(),
  // Private provider checkpoints, never returned through the conversation DTO.
  checkpoints: z
    .array(
      z.object({
        connectionId: z.string(),
        proof: z.string().length(64),
        throughItemId: z.string(),
        session: z.string().min(1),
        account: z.string().min(1),
      }),
    )
    .optional(),
  nativeSessionId: z.string().min(1).nullable(),
  accountFingerprint: z.string().min(1).nullable().default(null),
});
export type StoredLocalConversation = z.infer<typeof StoredConversationSchema>;
const StoredMessageSchema = AssistantRuntimeMessageViewSchema.extend({ complete: z.boolean() });
const rowSchema = z.object({ record_json: z.string() });
type LocalTable = 'ai_local_agent_connections' | 'ai_local_conversations';

function decode<T>(row: unknown, schema: z.ZodType<T>): T {
  return schema.parse(JSON.parse(rowSchema.parse(row).record_json));
}
function connectionFingerprint(connection: LocalAgentConnection) {
  // Launch arguments and the credential binding are part of the connection
  // identity: changing either must not resume a native session spawned under
  // the old environment.
  const launch = connection.acpLaunch;
  return createHash('sha256')
    .update(
      JSON.stringify([
        connection.driver,
        connection.executablePath,
        connection.homePath ?? null,
        ...(connection.wslDistribution ? ['wsl', connection.wslDistribution] : []),
        launch
          ? [
              launch.args,
              launch.credentialEnvName ?? null,
              launch.credential
                ? [launch.credential.envName, launch.credential.credentialRef]
                : null,
            ]
          : null,
      ]),
    )
    .digest('hex');
}

/** Profile-scoped local records. Native checkpoints and credentials are never copied here. */
export class LocalAgentRepository implements LocalAgentRuntimeStore {
  constructor(private readonly db: IElectronDatabase) {}

  /** Called only while the Profile descriptor is pending, before markReady.
   * A failed first activation can retry this transaction; reads never backfill. */
  async initializeNewProfile(owner: string): Promise<void> {
    await this.db.writeTransaction(async (tx) => {
      if (
        await tx.getOptional(
          `SELECT 1 FROM ai_local_agent_connections WHERE identity_id = ?
          UNION ALL SELECT 1 FROM ai_agent_instances WHERE identity_id = ?
          UNION ALL SELECT 1 FROM ai_agent_native_mappings WHERE identity_id = ?
          UNION ALL SELECT 1 FROM ai_local_conversations WHERE identity_id = ?
          UNION ALL SELECT 1 FROM ai_agent_conversation_bindings WHERE identity_id = ?
          LIMIT 1`,
          [owner, owner, owner, owner, owner],
        )
      )
        return;
      const now = Date.now();
      for (const [driver, name] of [
        ['codex', 'Codex'],
        ['dsh', 'DSH'],
      ] as const) {
        const connection = LocalAgentConnectionSchema.parse({
          id: randomUUID(),
          driver,
          name,
          instanceSlug: driver,
          executablePath: LOCAL_AGENT_DEFAULT_EXECUTABLES[driver],
          enabled: true,
          nativePermissionMode: 'supervised',
          writeScopes: [],
          revision: 1,
          createdAt: now,
          updatedAt: now,
        });
        await tx.execute(
          'INSERT INTO ai_local_agent_connections (id, identity_id, record_json) VALUES (?, ?, ?)',
          [connection.id, owner, JSON.stringify(connection)],
        );
      }
    });
  }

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
  async getDefaultChoice(owner: string): Promise<AssistantRuntimeChoice> {
    const connection = (await this.listConnections(owner)).find((value) => value.defaultModelId);
    return connection?.defaultModelId
      ? {
          runtimeKind: 'local_agent',
          connectionId: connection.id,
          modelId: connection.defaultModelId,
        }
      : { runtimeKind: 'builtin' };
  }
  async setDefaultChoice(owner: string, input: AssistantRuntimeChoice): Promise<void> {
    const choice = AssistantRuntimeChoiceSchema.parse(input);
    await this.db.writeTransaction(async (tx) => {
      if (choice.runtimeKind === 'local_agent') {
        await this.read(
          'ai_local_agent_connections',
          owner,
          choice.connectionId,
          LocalAgentConnectionSchema,
          tx,
        );
      }
      const rows = await tx.getAll<unknown>(
        'SELECT record_json FROM ai_local_agent_connections WHERE identity_id = ?',
        [owner],
      );
      for (const row of rows) {
        const connection = decode(row, LocalAgentConnectionSchema);
        const defaultModelId =
          choice.runtimeKind === 'local_agent' && choice.connectionId === connection.id
            ? choice.modelId
            : undefined;
        await tx.execute(
          'UPDATE ai_local_agent_connections SET record_json = ? WHERE id = ? AND identity_id = ?',
          [JSON.stringify({ ...connection, defaultModelId }), connection.id, owner],
        );
      }
    });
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
      const conversations = await tx.getAll<unknown>(
        'SELECT record_json FROM ai_local_conversations WHERE identity_id = ?',
        [owner],
      );
      if (conversations.some((row) => decode(row, StoredConversationSchema).connectionId === id))
        throw new LocalAgentError('CONFLICT');
      await tx.execute('DELETE FROM ai_local_agent_connections WHERE id = ? AND identity_id = ?', [
        id,
        owner,
      ]);
    });
  }
  async createConversation(
    owner: string,
    input: LocalAgentConversationCreate,
  ): Promise<StoredLocalConversation> {
    const parsed = LocalAgentConversationCreateSchema.parse(input);
    return this.db.writeTransaction(async (tx) => {
      const connection = await this.read(
        'ai_local_agent_connections',
        owner,
        parsed.connectionId,
        LocalAgentConnectionSchema,
        tx,
      );
      if (!connection.enabled) throw new LocalAgentError('LOCAL_AGENT_UNAVAILABLE');
      const now = Date.now();
      const conversation = StoredConversationSchema.parse({
        ...parsed,
        id: randomUUID(),
        runtimeKind: 'local_agent',
        driver: connection.driver,
        connectionFingerprint: connectionFingerprint(connection),
        historyOrderVersion: 1,
        nativeSessionId: null,
        createdAt: now,
        updatedAt: now,
      });
      await tx.execute(
        'INSERT INTO ai_local_conversations (id, identity_id, record_json) VALUES (?, ?, ?)',
        [conversation.id, owner, JSON.stringify(conversation)],
      );
      return conversation;
    });
  }
  getConversation(owner: string, id: string): Promise<StoredLocalConversation> {
    return this.read('ai_local_conversations', owner, id, StoredConversationSchema);
  }
  async listConversations(owner: string): Promise<StoredLocalConversation[]> {
    const rows = await this.db.getAll<unknown>(
      'SELECT record_json FROM ai_local_conversations WHERE identity_id = ? ORDER BY id LIMIT 1000',
      [owner],
    );
    return rows
      .map((row) => decode(row, StoredConversationSchema))
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }
  async searchArchivedTitles(
    owner: string,
    query: ArchivedTitleQuery,
  ): Promise<StoredLocalConversation[]> {
    const time = "json_extract(record_json, '$.updatedAt')";
    const before = query.before;
    const rows = await this.db.getAll<unknown>(
      `SELECT record_json FROM ai_local_conversations
       WHERE identity_id = ? AND json_extract(record_json, '$.status') = 'Archived'
         AND instr(json_extract(record_json, '$.name'), ?) > 0
         ${before ? `AND (${time} < ? OR (${time} = ? AND id < ?))` : ''}
       ORDER BY ${time} DESC, id DESC LIMIT ?`,
      [
        owner,
        query.title,
        ...(before ? [before.updatedAt, before.updatedAt, before.id] : []),
        query.limit,
      ],
    );
    return rows.map((row) => decode(row, StoredConversationSchema));
  }

  async resolveConversation(owner: string, id: string) {
    const conversation = await this.getConversation(owner, id);
    const connection = await this.getConnection(owner, conversation.connectionId);
    if (!connection.enabled) throw new LocalAgentError('LOCAL_AGENT_UNAVAILABLE');
    if (conversation.connectionFingerprint !== connectionFingerprint(connection))
      throw new LocalAgentError('LOCAL_AGENT_SESSION_UNAVAILABLE');
    return { conversation, connection };
  }
  async bindSession(
    owner: string,
    id: string,
    nativeSessionId: string,
    accountFingerprint?: string,
    modelId?: string,
    expectedConnectionId?: string,
  ): Promise<void> {
    await this.db.writeTransaction(async (tx) => {
      const conversation = await this.read(
        'ai_local_conversations',
        owner,
        id,
        StoredConversationSchema,
        tx,
      );
      // A turn admitted before a switch must never bind its native session
      // onto the Agent the conversation has since moved to.
      if (expectedConnectionId && conversation.connectionId !== expectedConnectionId)
        throw new LocalAgentError('LOCAL_AGENT_SESSION_UNAVAILABLE');
      const handoff = conversation.pendingHandoff;
      const handoffSession =
        handoff && handoff.toConnectionId === conversation.connectionId
          ? handoff.nativeSessionId
          : undefined;
      if (
        conversation.nativeSessionId &&
        conversation.nativeSessionId !== nativeSessionId &&
        // The bound session belongs to an unconsumed handoff attempt that
        // failed; a retry that creates a fresh target session rebinds both.
        handoffSession !== conversation.nativeSessionId
      )
        throw new LocalAgentError('LOCAL_AGENT_SESSION_UNAVAILABLE');
      if (
        conversation.accountFingerprint &&
        accountFingerprint &&
        conversation.accountFingerprint !== accountFingerprint &&
        handoffSession !== conversation.nativeSessionId
      )
        throw new LocalAgentError('LOCAL_AGENT_SESSION_UNAVAILABLE');
      const next = StoredConversationSchema.parse({
        ...conversation,
        nativeSessionId,
        accountFingerprint: accountFingerprint ?? conversation.accountFingerprint,
        modelId: modelId ?? conversation.modelId,
        // Bind the handoff to the target session it was delivered into, so a
        // failed first turn can resume that session instead of starting over.
        ...(handoff && handoff.toConnectionId === conversation.connectionId
          ? { pendingHandoff: { ...handoff, nativeSessionId } }
          : {}),
        updatedAt: Date.now(),
      });
      await tx.execute(
        'UPDATE ai_local_conversations SET record_json = ? WHERE id = ? AND identity_id = ?',
        [JSON.stringify(next), id, owner],
      );
    });
  }
  sessionTransition(
    conversation: StoredLocalConversation,
    connection: LocalAgentConnection,
    automatic: boolean,
  ) {
    return nativeSessionTransition({
      sameInstance: conversation.connectionId === connection.id,
      automatic: automatic && !conversation.pendingHandoff,
      sameLaunch:
        conversation.driver === connection.driver &&
        conversation.connectionFingerprint === connectionFingerprint(connection),
      driver: connection.driver,
      hasSession: Boolean(conversation.nativeSessionId),
      hasAccountBinding: Boolean(conversation.accountFingerprint),
    });
  }

  /**
   * Move an existing conversation to another Agent/model without creating a new
   * one (T3 `provider.switch`).
   *
   * History, item ordering and the conversation id are untouched. Cross-instance
   * switches clear native state unless automatically resuming a compatible binding.
   */
  async switchConversation(
    owner: string,
    id: string,
    input: {
      connectionId: string;
      modelId: string;
      handoff?: LocalAgentContextHandoff;
      checkpointProof?: string;
      restoreThrough?: string;
      restoreProof?: string;
      expected?: HandoffExpectation;
    },
  ): Promise<StoredLocalConversation> {
    return this.db.writeTransaction(async (tx) => {
      const conversation = await this.read(
        'ai_local_conversations',
        owner,
        id,
        StoredConversationSchema,
        tx,
      );
      const connection = await this.read(
        'ai_local_agent_connections',
        owner,
        input.connectionId,
        LocalAgentConnectionSchema,
        tx,
      );
      if (!connection.enabled) throw new LocalAgentError('LOCAL_AGENT_UNAVAILABLE');
      // Fence both endpoints again in the same transaction that writes the grant.
      if (input.expected) {
        const { source, target } = input.expected;
        const previous = await this.read(
          'ai_local_agent_connections',
          owner,
          conversation.connectionId,
          LocalAgentConnectionSchema,
          tx,
        );
        if (
          !previous.enabled ||
          (!input.handoff &&
            !input.restoreThrough &&
            connectionFingerprint(previous) !== conversation.connectionFingerprint) ||
          source.id !== previous.id ||
          source.modelId !== conversation.modelId ||
          source.revision !== previous.revision ||
          source.createdAt !== previous.createdAt ||
          target.id !== connection.id ||
          target.revision !== connection.revision ||
          target.createdAt !== connection.createdAt ||
          target.modelId !== input.modelId
        )
          throw new LocalAgentError('CONFLICT');
      }
      const sameConnection = conversation.connectionId === connection.id;
      const fingerprint = connectionFingerprint(connection);
      const transition = this.sessionTransition(
        conversation,
        connection,
        Boolean(input.expected && !input.handoff),
      );
      if (input.expected && !input.handoff && !input.restoreThrough && transition !== 'continue')
        throw new LocalAgentError('CONFLICT');
      if (transition === 'reject') throw new LocalAgentError('LOCAL_AGENT_SESSION_UNAVAILABLE');
      const checkpoint =
        input.expected && input.restoreThrough && input.restoreProof
          ? conversation.checkpoints?.find(
              (c) =>
                c.connectionId === connection.id &&
                c.proof === input.restoreProof &&
                c.throughItemId === input.restoreThrough,
            )
          : undefined;
      if (input.restoreThrough && !checkpoint) throw new LocalAgentError('CONFLICT');
      // A reviewed transfer or explicit skip must never revive an earlier binding.
      const checkpoints = sameConnection
        ? conversation.checkpoints
        : input.expected
          ? (conversation.checkpoints ?? []).filter(
              (c) =>
                c.connectionId !== connection.id && c.connectionId !== conversation.connectionId,
            )
          : undefined;
      if (
        checkpoints &&
        input.checkpointProof &&
        input.handoff?.throughItemId &&
        !conversation.pendingHandoff &&
        conversation.nativeSessionId &&
        conversation.accountFingerprint
      ) {
        checkpoints.push({
          connectionId: conversation.connectionId,
          proof: input.checkpointProof,
          throughItemId: input.handoff.throughItemId,
          session: conversation.nativeSessionId,
          account: conversation.accountFingerprint,
        });
      }
      const next = StoredConversationSchema.parse({
        ...conversation,
        connectionId: connection.id,
        driver: connection.driver,
        modelId: input.modelId,
        connectionFingerprint: fingerprint,
        checkpoints: checkpoints?.length ? checkpoints : undefined,
        nativeSessionId:
          transition === 'continue' ? conversation.nativeSessionId : (checkpoint?.session ?? null),
        accountFingerprint:
          transition === 'continue'
            ? conversation.accountFingerprint
            : (checkpoint?.account ?? null),
        handoffReceipt: input.handoff?.selection?.length
          ? {
              grantId: randomUUID(),
              selected: input.handoff.selection.length,
              included: 0,
              state: 'pending',
            }
          : sameConnection
            ? conversation.handoffReceipt
            : undefined,
        pendingHandoff: input.handoff ?? (sameConnection ? conversation.pendingHandoff : undefined),
        updatedAt: Date.now(),
      });
      await tx.execute(
        'UPDATE ai_local_conversations SET record_json = ? WHERE id = ? AND identity_id = ?',
        [JSON.stringify(next), id, owner],
      );
      return next;
    });
  }
  /** Update only the observed grant. Retry/deferred keep references, terminal states discard them. */
  async recordHandoff(
    owner: string,
    id: string,
    grantId: string | undefined,
    state: 'invalid' | 'revoked' | 'retry' | 'deferred',
    included = 0,
  ): Promise<void> {
    await this.db.writeTransaction(async (tx) => {
      const conversation = await this.read(
        'ai_local_conversations',
        owner,
        id,
        StoredConversationSchema,
        tx,
      );
      const receipt = conversation.handoffReceipt;
      if (!conversation.pendingHandoff || receipt?.grantId !== grantId)
        throw new LocalAgentError('CONFLICT');
      const rest = StoredConversationSchema.parse({
        ...conversation,
        pendingHandoff:
          state === 'retry' || state === 'deferred' ? conversation.pendingHandoff : undefined,
        handoffReceipt: receipt
          ? { ...receipt, state, included: state === 'revoked' ? receipt.included : included }
          : undefined,
      });
      await tx.execute(
        'UPDATE ai_local_conversations SET record_json = ? WHERE id = ? AND identity_id = ?',
        [JSON.stringify(rest), id, owner],
      );
    });
  }
  /** Upgrade old history once, preserving its previous created_at/id order. */
  private async ensureHistoryOrder(
    tx: IElectronDatabaseTransaction,
    owner: string,
    conversation: StoredLocalConversation,
  ): Promise<StoredLocalConversation> {
    if (conversation.historyOrderVersion === 1) return conversation;
    const rows = await tx.getAll<unknown>(
      'SELECT record_json FROM ai_local_conversation_items WHERE identity_id = ? AND conversation_id = ? ORDER BY created_at, id',
      [owner, conversation.id],
    );
    let last = -1;
    for (const row of rows) {
      const item = decode(row, StoredMessageSchema);
      const createdAt = nextHistoryTimestamp(item.createdAt, last);
      if (createdAt !== item.createdAt) {
        await tx.execute(
          'UPDATE ai_local_conversation_items SET created_at = ?, record_json = ? WHERE id = ? AND identity_id = ? AND conversation_id = ?',
          [createdAt, JSON.stringify({ ...item, createdAt }), item.id, owner, conversation.id],
        );
      }
      last = createdAt;
    }
    const next: StoredLocalConversation = { ...conversation, historyOrderVersion: 1 };
    await tx.execute(
      'UPDATE ai_local_conversations SET record_json = ? WHERE id = ? AND identity_id = ?',
      [JSON.stringify(next), conversation.id, owner],
    );
    return next;
  }

  async saveMessage(
    owner: string,
    message: AssistantRuntimeMessageView,
    complete: boolean,
    handoff?: { grantId: string | undefined; included: number },
  ): Promise<void> {
    const item = StoredMessageSchema.parse({ ...message, complete });
    if (item.content.length > 200_000) throw new LocalAgentError('LOCAL_AGENT_PROTOCOL_ERROR');
    await this.db.writeTransaction(async (tx) => {
      const conversation = await this.ensureHistoryOrder(
        tx,
        owner,
        await this.read(
          'ai_local_conversations',
          owner,
          item.conversationId,
          StoredConversationSchema,
          tx,
        ),
      );
      // Persist the completed reply and consume its exact grant in the same row update.
      // There must be no second receipt write that could turn a saved success into a retry.
      if (
        handoff &&
        complete &&
        item.role === 'assistant' &&
        conversation.pendingHandoff &&
        conversation.handoffReceipt?.grantId === handoff.grantId
      ) {
        if (handoff.included) conversation.pendingHandoff = undefined;
        if (conversation.handoffReceipt) {
          conversation.handoffReceipt.included = handoff.included;
          conversation.handoffReceipt.state = handoff.included ? 'assembled' : 'deferred';
        }
      }
      const existing = await tx.getOptional<{
        identity_id: string;
        conversation_id: string;
        created_at: number;
      }>(
        'SELECT identity_id, conversation_id, created_at FROM ai_local_conversation_items WHERE id = ?',
        [item.id],
      );
      if (
        existing &&
        (existing.identity_id !== owner || existing.conversation_id !== item.conversationId)
      )
        throw new LocalAgentError('CONFLICT');
      const latest = existing
        ? null
        : await tx.getOptional<{ created_at: number }>(
            'SELECT created_at FROM ai_local_conversation_items WHERE identity_id = ? AND conversation_id = ? ORDER BY created_at DESC LIMIT 1',
            [owner, item.conversationId],
          );
      // The persisted timestamp is a logical clock: allocate only on first insert.
      // Streaming updates must never move an item or alter the latest-500 window.
      const createdAt =
        existing?.created_at ?? nextHistoryTimestamp(item.createdAt, latest?.created_at ?? null);
      const stored = StoredMessageSchema.parse({ ...item, createdAt });
      // Transactional existence check prevents late events resurrecting a deleted conversation.
      await tx.execute(
        'INSERT OR REPLACE INTO ai_local_conversation_items (id, identity_id, conversation_id, created_at, record_json) VALUES (?, ?, ?, ?, ?)',
        [item.id, owner, item.conversationId, createdAt, JSON.stringify(stored)],
      );
      await tx.execute(
        'UPDATE ai_local_conversations SET record_json = ? WHERE id = ? AND identity_id = ?',
        [JSON.stringify({ ...conversation, updatedAt: Date.now() }), conversation.id, owner],
      );
    });
  }
  async listMessages(owner: string, conversationId: string, beforeCreatedAt?: number) {
    return this.db.writeTransaction(async (tx) => {
      await this.ensureHistoryOrder(
        tx,
        owner,
        await this.read(
          'ai_local_conversations',
          owner,
          conversationId,
          StoredConversationSchema,
          tx,
        ),
      );
      // ensureHistoryOrder and saveMessage keep timestamps strictly increasing per conversation.
      const pageSize = 500;
      const rows = await tx.getAll<unknown>(
        `SELECT record_json FROM ai_local_conversation_items
         WHERE identity_id = ? AND conversation_id = ? ${beforeCreatedAt === undefined ? '' : 'AND created_at < ?'}
         ORDER BY created_at DESC LIMIT ?`,
        [
          owner,
          conversationId,
          ...(beforeCreatedAt === undefined ? [] : [beforeCreatedAt]),
          pageSize + 1,
        ],
      );
      const hasOlder = rows.length > pageSize;
      const items = rows
        .slice(0, pageSize)
        .map((row) => decode(row, StoredMessageSchema))
        .reverse();
      return {
        conversationId,
        // An assistant message that never reached a terminal save and carries
        // no outcome was interrupted (cancel path missed, process exit): mark
        // it instead of letting it reload as a success. The runtime strips
        // this back off while that run is still actively streaming.
        messages: items.map(({ complete, ...message }) =>
          !complete && message.role === 'assistant' && !message.runOutcome
            ? {
                ...message,
                runOutcome: {
                  runId: message.localAgentSource?.runId ?? message.id,
                  status: 'interrupted' as const,
                },
              }
            : message,
        ),
        ...(hasOlder ? { olderBeforeCreatedAt: items[0]!.createdAt } : {}),
        incomplete: hasOlder || items.some((item) => !item.complete),
      };
    });
  }
  /** Claim the answer in the same Profile transaction as its pending-state check. */
  async settleGoalClarification(
    owner: string,
    conversationId: string,
    draftId: string,
    runId: string,
    answer: string | null,
  ): Promise<AssistantRuntimeMessageView | null> {
    return this.db.writeTransaction(async (tx) => {
      const row = await tx.getOptional<unknown>(
        'SELECT record_json FROM ai_local_conversation_items WHERE id = ? AND identity_id = ? AND conversation_id = ?',
        [draftId, owner, conversationId],
      );
      if (!row) return null;
      const message = decode(row, StoredMessageSchema);
      const pending = message.goalClarification;
      if (
        !pending ||
        pending.runId !== runId ||
        pending.draftId !== draftId ||
        pending.status !== 'pending'
      )
        return null;
      const next = StoredMessageSchema.parse({
        ...message,
        goalClarification: {
          ...pending,
          status: answer === null ? 'cancelled' : 'answered',
          ...(answer === null ? {} : { answer }),
        },
      });
      await tx.execute(
        'UPDATE ai_local_conversation_items SET record_json = ? WHERE id = ? AND identity_id = ? AND conversation_id = ?',
        [JSON.stringify(next), draftId, owner, conversationId],
      );
      return next;
    });
  }
  async renameConversation(
    owner: string,
    id: string,
    name: string,
    expectedVersion: number,
    automatic = false,
  ) {
    const title = sanitizeConversationTitle(name);
    if (!title) throw new LocalAgentError('LOCAL_AGENT_UNSUPPORTED_INPUT');
    return this.db.writeTransaction(async (tx) => {
      const conversation = await this.read(
        'ai_local_conversations',
        owner,
        id,
        StoredConversationSchema,
        tx,
      );
      if (!automatic && expectedVersion === 1 && conversation.version === 2) expectedVersion = 2;
      if ((conversation.version ?? 1) !== expectedVersion || (automatic && expectedVersion !== 1))
        throw new LocalAgentError('CONFLICT');
      const next = StoredConversationSchema.parse({
        ...conversation,
        name: title,
        version: nextConversationTitleVersion(expectedVersion, automatic),
        updatedAt: Date.now(),
      });
      await tx.execute(
        'UPDATE ai_local_conversations SET record_json = ? WHERE id = ? AND identity_id = ?',
        [JSON.stringify(next), id, owner],
      );
      return LocalAgentConversationSchema.strip().parse(next);
    });
  }
  async setConversationStatus(owner: string, id: string, status: 'Active' | 'Archived') {
    return this.db.writeTransaction(async (tx) => {
      const conversation = await this.read(
        'ai_local_conversations',
        owner,
        id,
        StoredConversationSchema,
        tx,
      );
      const next = StoredConversationSchema.parse({ ...conversation, status });
      await tx.execute(
        'UPDATE ai_local_conversations SET record_json = ? WHERE id = ? AND identity_id = ?',
        [JSON.stringify(next), id, owner],
      );
      return LocalAgentConversationSchema.strip().parse(next);
    });
  }
  async deleteConversation(owner: string, id: string): Promise<boolean> {
    return this.db.writeTransaction(async (tx) => {
      const row = await tx.getOptional(
        'SELECT id FROM ai_local_conversations WHERE id = ? AND identity_id = ?',
        [id, owner],
      );
      if (!row) return false;
      await tx.execute('DELETE FROM ai_local_conversations WHERE id = ? AND identity_id = ?', [
        id,
        owner,
      ]);
      await tx.execute(
        'DELETE FROM ai_local_conversation_items WHERE conversation_id = ? AND identity_id = ?',
        [id, owner],
      );
      return true;
    });
  }
}
