import type { ArchivedTitleQuery } from '../domain/repositories/i-ai-conversation-repository';
import type {
  HandoffExpectation,
  HandoffSelection,
  LocalAgentConnection,
  LocalAgentContextHandoff,
  LocalAgentConversationCreate,
  LocalAgentDriver,
  LocalAgentStatus,
} from '@memoflow/ai-contracts';
import {
  HandoffSelectionSchema,
  LocalAgentConversationSchema,
} from '@memoflow/ai-contracts';
import { createHash, randomUUID } from 'node:crypto';
import { LocalAgentError } from '../../shared/local-agent-error';
import {
  handoffReferences,
  selectedHandoffItems,
  type HandoffItem,
} from './native-handoff';
import { restoreNativeAttachmentMessage } from './native-attachments';
import { nativeModelVisibilityContext } from './native-identity';
import {
  connectionIdentity,
  type ActiveRun,
  type ConversationInput,
  type HandoffPlan,
  type LocalAgentRuntimeOptions,
} from './local-agent-runtime-types';

/**
 * Conversation/session lifecycle: listing, creation/rename/status, switch
 * with handoff proofs, message listing, suspension queries and per-conversation
 * command serialization.
 *
 * Extracted from `local-agent-runtime.ts` for #1677 Phase 3. The class keeps
 * delegating methods so the public method surface and behavior are unchanged.
 */
export interface RuntimeSessionContext {
  readonly options: LocalAgentRuntimeOptions;
  readonly runs: Map<string, ActiveRun>;
  readonly conversationLocks: Map<string, Promise<void>>;
  assertActive(): void;
  persist<T>(work: () => Promise<T>): Promise<T>;
  cancel(run: ActiveRun): void;
  readSnapshot(identityId: string, id: string): Promise<{ status: LocalAgentStatus | null; fresh: boolean }>;
  loadCatalogConnection(identityId: string, id: string): Promise<LocalAgentConnection | null>;
  executableFacts(connection: LocalAgentConnection): {
    resolvedExecutablePath?: string;
    executableSignature?: string;
  };
}

import { executableFacts, loadCatalogConnection, readSnapshot } from './local-agent-runtime-catalog';
export async function listConversations(ctx: RuntimeSessionContext, identityId: string, search?: ArchivedTitleQuery) {
  ctx.assertActive();
  return (
    await ctx.persist(() =>
      search
        ? ctx.options.store.searchArchivedTitles(identityId, search)
        : ctx.options.store.listConversations(identityId),
    )
  ).map((value) =>
    LocalAgentConversationSchema.parse({
      id: value.id,
      runtimeKind: value.runtimeKind,
      connectionId: value.connectionId,
      modelId: value.modelId,
      name: value.name,
      version: value.version ?? 1,
      status: value.status,
      driver: value.driver,
      createdAt: value.createdAt,
      updatedAt: value.updatedAt,
      handoffReceipt: value.handoffReceipt,
    }),
  );
}

export async function renameConversation(ctx: RuntimeSessionContext, 
  identityId: string,
  id: string,
  name: string,
  expectedVersion: number,
  automatic = false,
) {
  ctx.assertActive();
  return ctx.persist(() =>
    ctx.options.store.renameConversation(identityId, id, name, expectedVersion, automatic),
  );
}

export async function setConversationStatus(ctx: RuntimeSessionContext, identityId: string, id: string, status: 'Active' | 'Archived') {
  ctx.assertActive();
  // A live run can be waiting for user input; never cancel it as an archive side effect.
  if (
    status === 'Archived' &&
    [...ctx.runs.values()].some(
      (run) => run.identityId === identityId && run.conversationId === id,
    )
  )
    throw new LocalAgentError('CONFLICT');
  return ctx.persist(() => ctx.options.store.setConversationStatus(identityId, id, status));
}

export async function createConversation(ctx: RuntimeSessionContext, identityId: string, input: LocalAgentConversationCreate) {
  // Creation is always optimistic: a missing/stale snapshot is "not discovered yet",
  // not a failure. Only a *fresh* snapshot can reject, and only for a deterministic
  // state or a fresh ready catalog that does not advertise the requested model.
  const { status, fresh } = await readSnapshot(ctx as never, identityId, input.connectionId);
  if (status && fresh) {
    if (status.status === 'login_required' || status.status === 'not_installed') {
      const connection = await loadCatalogConnection(ctx as never, identityId, input.connectionId);
      throw new LocalAgentError(
        status.status === 'login_required'
          ? 'LOCAL_AGENT_LOGIN_REQUIRED'
          : 'LOCAL_AGENT_NOT_INSTALLED',
        connection?.driver,
      );
    }
    if (status.status === 'ready' && !status.models.some((model) => model.id === input.modelId))
      throw new LocalAgentError('LOCAL_AGENT_MODEL_UNSUPPORTED');
  }
  ctx.assertActive();
  const saved = await ctx.persist(() =>
    ctx.options.store.createConversation(identityId, input),
  );
  const {
    checkpoints: _checkpoints,
    nativeSessionId: _native,
    connectionFingerprint: _configuration,
    accountFingerprint: _account,
    historyOrderVersion: _historyOrder,
    ...view
  } = saved;
  return LocalAgentConversationSchema.parse(view);
}

export async function handoffSourceProof(ctx: RuntimeSessionContext, owner: string, source: HandoffExpectation['source']) {
  const previous = await ctx.persist(async () => {
    try {
      return await ctx.options.store.getConnection(owner, source.id);
    } catch (error) {
      if (error instanceof LocalAgentError && error.code === 'NOT_FOUND') return null;
      throw error;
    }
  });
  if (
    !previous?.enabled ||
    previous.revision !== source.revision ||
    previous.createdAt !== source.createdAt
  )
    return null;
  try {
    const visible = nativeModelVisibilityContext(previous, await connectionIdentity(previous));
    return createHash('sha256')
      .update(
        JSON.stringify(['memoflow:handoff-source:v1', owner, source.id, source.modelId, visible]),
      )
      .digest('hex');
  } catch {
    return null;
  }
}

export async function handoffTargetProof(ctx: RuntimeSessionContext, 
  owner: string,
  connection: LocalAgentConnection,
  modelId: string,
): Promise<string | null> {
  const facts = executableFacts(ctx as never, connection);
  if (!connection.enabled || !facts.executableSignature) return null;
  try {
    const identity = await connectionIdentity(connection);
    return createHash('sha256')
      .update(
        JSON.stringify([
          'memoflow:handoff-target:v1',
          owner,
          connection.id,
          connection.createdAt,
          connection.revision,
          nativeModelVisibilityContext(connection, identity),
          facts,
          modelId,
          connection.nativePermissionMode,
          connection.writeScopes,
        ]),
      )
      .digest('hex');
  } catch {
    return null;
  }
}

export async function handoffForTurn(ctx: RuntimeSessionContext, 
  identityId: string,
  modelId: string,
  conversation: {
    id: string;
    driver: LocalAgentDriver;
    modelId: string;
    pendingHandoff?: LocalAgentContextHandoff;
    handoffReceipt?: { grantId: string };
  },
): Promise<
  | {
      readonly grantId: string | undefined;
      /**
       * Recheck the grant after knowledge hydration. `undefined` means the
       * grant no longer applies; its receipt was recorded invalid.
       */
      plan: (recovery?: Map<string, HandoffItem>) => Promise<HandoffPlan | undefined>;
    }
  | undefined
> {
  const handoff = conversation.pendingHandoff;
  if (!handoff) return undefined;
  const history = await ctx.persist(() =>
    ctx.options.store.listMessages(identityId, conversation.id),
  );
  const items = selectedHandoffItems(history.messages, handoff, conversation.id);
  if (!items.length) {
    await ctx.persist(() =>
      ctx.options.store.recordHandoff(
        identityId,
        conversation.id,
        conversation.handoffReceipt?.grantId,
        'invalid',
      ),
    );
    return undefined;
  }
  return {
    grantId: conversation.handoffReceipt?.grantId,
    plan: async (recovery) => {
      // Check again after knowledge hydration, immediately before driver.run.
      const source = handoff.sourceBinding;
      const latest = await ctx.persist(() =>
        ctx.options.store.getConnection(identityId, handoff.toConnectionId),
      );
      if (
        (source &&
          (source.id !== handoff.fromConnectionId ||
            source.modelId !== handoff.fromModelId ||
            !handoff.sourceProof ||
            handoff.sourceProof !== (await handoffSourceProof(ctx, identityId, source)))) ||
        !handoff.targetProof ||
        handoff.targetProof !== (await handoffTargetProof(ctx, identityId, latest, modelId))
      ) {
        await ctx.persist(() =>
          ctx.options.store.recordHandoff(
            identityId,
            conversation.id,
            conversation.handoffReceipt?.grantId,
            'invalid',
          ),
        );
        return undefined;
      }
      // The digest is sized to the share of the one shared budget the
      // allocator leaves after higher-priority policy and selections, so a
      // large digest can never crowd out what the user just selected.
      const base = {
        conversationId: conversation.id,
        fromDriver: handoff.fromDriver,
        fromModelId: handoff.fromModelId,
        toDriver: conversation.driver,
        toModelId: conversation.modelId,
        items,
        ...(recovery ? { recovery } : {}),
        ...(handoff.delta ? { delta: handoff.delta } : {}),
      };
      return { selected: items.length, base };
    },
  };
}

export async function listMessages(ctx: RuntimeSessionContext, input: ConversationInput & { beforeCreatedAt?: number }) {
  ctx.assertActive();
  const history = await ctx.persist(() =>
    ctx.options.store.listMessages(
      input.identityId,
      input.conversationId,
      input.beforeCreatedAt,
    ),
  );
  // The store marks outcome-less incomplete replies `interrupted`; while
  // that run is still streaming here it has no terminal state yet.
  const activeRunIds = new Set(
    [...ctx.runs.values()]
      .filter(
        (run) =>
          run.identityId === input.identityId && run.conversationId === input.conversationId,
      )
      .map((run) => run.runId),
  );
  const messages = [];
  let activeRunId: string | undefined;
  for (const message of history.messages) {
    const restored =
      message.runOutcome?.status === 'interrupted' && activeRunIds.has(message.runOutcome.runId)
        ? { ...message, runOutcome: undefined }
        : message;
    if (restored !== message) activeRunId = message.runOutcome?.runId;
    // Older pages are for find only. Do not read staging files or send preview bytes over IPC.
    if (input.beforeCreatedAt !== undefined) {
      const text = await restoreNativeAttachmentMessage(restored, undefined);
      messages.push({
        ...text,
        attachments: text.attachments.map(({ mediaType, filename }) => ({ mediaType, filename })),
      });
    } else {
      messages.push(await restoreNativeAttachmentMessage(restored, ctx.options.cwd));
    }
  }
  return { ...history, messages, activeRunId };
}

export async function deleteConversation(ctx: RuntimeSessionContext, input: ConversationInput) {
  ctx.assertActive();
  for (const run of ctx.runs.values())
    if (run.identityId === input.identityId && run.conversationId === input.conversationId)
      ctx.cancel(run);
  return ctx.persist(() =>
    ctx.options.store.deleteConversation(input.identityId, input.conversationId),
  );
}

export async function revokeHandoff(ctx: RuntimeSessionContext, identityId: string, id: string, grantId: string) {
  ctx.assertActive();
  return withConversationLock(ctx, identityId, id, async () => {
    if (hasActiveRun(ctx, identityId, id)) throw new LocalAgentError('CONFLICT');
    await ctx.persist(() =>
      ctx.options.store.recordHandoff(identityId, id, grantId, 'revoked'),
    );
    const {
      checkpoints: _checkpoints,
      nativeSessionId: _native,
      connectionFingerprint: _configuration,
      accountFingerprint: _account,
      historyOrderVersion: _history,
      ...view
    } = await ctx.persist(() => ctx.options.store.getConversation(identityId, id));
    return LocalAgentConversationSchema.parse(view);
  });
}

export async function switchConversation(ctx: RuntimeSessionContext, 
  identityId: string,
  id: string,
  input: {
    connectionId: string;
    modelId: string;
    selection?: HandoffSelection;
    expected?: HandoffExpectation;
  },
): Promise<import('@memoflow/ai-contracts').LocalAgentConversation> {
  return withConversationLock(ctx, identityId, id, () =>
    switchConversationLocked(ctx, identityId, id, input),
  );
}

export async function switchConversationLocked(ctx: RuntimeSessionContext, 
  identityId: string,
  id: string,
  input: {
    connectionId: string;
    modelId: string;
    selection?: HandoffSelection;
    expected?: HandoffExpectation;
  },
): Promise<import('@memoflow/ai-contracts').LocalAgentConversation> {
  ctx.assertActive();
  if (
    [...ctx.runs.values()].some(
      (run) => run.identityId === identityId && run.conversationId === id,
    )
  )
    throw new LocalAgentError('CONFLICT');
  if ((await listAskUserSuspensions(ctx, { identityId, conversationId: id })).length)
    throw new LocalAgentError('CONFLICT');
  const current = await ctx.persist(() => ctx.options.store.getConversation(identityId, id));
  const target = await ctx.persist(() =>
    ctx.options.store.getConnection(identityId, input.connectionId),
  );
  if (!target.enabled) throw new LocalAgentError('LOCAL_AGENT_UNAVAILABLE');
  const { expected } = input;
  if (
    expected &&
    (expected.owner !== identityId ||
      expected.conversationId !== id ||
      expected.source.id !== current.connectionId ||
      expected.source.modelId !== current.modelId ||
      expected.target.id !== target.id ||
      expected.target.modelId !== input.modelId ||
      expected.target.revision !== target.revision ||
      expected.target.createdAt !== target.createdAt ||
      current.connectionId === target.id)
  )
    throw new LocalAgentError('CONFLICT');
  // The switch must be usable immediately: an unknown catalog passes through so
  // the native session reports the real reason, but a fresh deterministic state
  // or a fresh catalog without the model fails before anything is written.
  const { status, fresh } = await readSnapshot(ctx as never, identityId, target.id);
  if (status && fresh) {
    if (status.status === 'login_required')
      throw new LocalAgentError('LOCAL_AGENT_LOGIN_REQUIRED', target.driver);
    if (status.status === 'not_installed')
      throw new LocalAgentError('LOCAL_AGENT_NOT_INSTALLED', target.driver);
    if (status.status === 'ready' && !status.models.some((model) => model.id === input.modelId))
      throw new LocalAgentError('LOCAL_AGENT_MODEL_UNSUPPORTED');
  }
  if (current.connectionId === target.id && current.modelId === input.modelId) {
    const {
      checkpoints: _checkpoints,
      nativeSessionId: _native,
      connectionFingerprint: _configuration,
      accountFingerprint: _account,
      historyOrderVersion: _historyOrder,
      ...view
    } = current;
    return LocalAgentConversationSchema.parse(view);
  }
  // A model-only change never expands or replaces an existing grant.
  const selection = HandoffSelectionSchema.parse(input.selection ?? []);
  // A direct picker switch supplies both endpoints. Its visible text is a fallback
  // only. Never replay it into a resumed session or override a reviewed selection.
  const resume =
    expected && ctx.options.store.sessionTransition(current, target, true) === 'continue';
  if (expected && !resume && !selection.length) throw new LocalAgentError('CONFLICT');
  const transfer = !resume && current.connectionId !== target.id && selection.length > 0;
  const targetProof = transfer
    ? await handoffTargetProof(ctx, identityId, target, input.modelId)
    : null;
  if (transfer && !targetProof) throw new LocalAgentError('LOCAL_AGENT_UNAVAILABLE');
  const sourceProof =
    expected && !resume ? await handoffSourceProof(ctx, identityId, expected.source) : null;
  if (expected && !resume && !sourceProof) throw new LocalAgentError('CONFLICT');
  let references = handoffReferences(selection);
  const history = transfer
    ? await ctx.persist(() => ctx.options.store.listMessages(identityId, id))
    : undefined;
  const throughItemId = history?.messages[history.messages.length - 1]?.id ?? null;
  if (
    history &&
    !selectedHandoffItems(history.messages, { throughItemId, selection: references }, id).length
  )
    throw new LocalAgentError('CONFLICT');
  // T3 delta_since_target_last_seen. Only reuse an exact target binding with
  // a known boundary in this conversation. Never infer recency from wall time.
  let checkpointProof: string | null = null;
  let restoreThrough: string | undefined;
  if (expected && history && targetProof) {
    if (
      (current.driver === 'codex' || current.driver === 'claude') &&
      current.nativeSessionId &&
      !current.pendingHandoff
    ) {
      const source = await ctx.persist(() =>
        ctx.options.store.getConnection(identityId, current.connectionId),
      );
      if (ctx.options.store.sessionTransition(current, source, false) === 'continue')
        checkpointProof = await handoffTargetProof(ctx, identityId, source, current.modelId);
    }
    const saved = current.checkpoints?.find(
      (c) => c.connectionId === target.id && c.proof === targetProof,
    );
    const boundary = saved
      ? history.messages.findIndex((row) => row.id === saved.throughItemId)
      : -1;
    if (saved && boundary >= 0) {
      const unseen = new Set(history.messages.slice(boundary + 1).map((row) => row.id));
      const delta = references.filter((row) => unseen.has(row.id));
      if (delta.length || boundary === history.messages.length - 1) {
        references = delta;
        restoreThrough = saved.throughItemId;
      }
    }
  }
  const switched = await ctx.persist(() =>
    ctx.options.store.switchConversation(identityId, id, {
      expected,
      checkpointProof: checkpointProof ?? undefined,
      restoreThrough,
      restoreProof: restoreThrough ? (targetProof ?? undefined) : undefined,
      connectionId: target.id,
      modelId: input.modelId,
      ...(!transfer || !references.length
        ? {}
        : {
            handoff: {
              ...(restoreThrough ? { delta: true as const } : {}),
              fromConnectionId: current.connectionId,
              ...(expected && sourceProof ? { sourceBinding: expected.source, sourceProof } : {}),
              fromDriver: current.driver,
              fromModelId: current.modelId,
              toConnectionId: target.id,
              throughItemId,
              selection: references,
              targetProof: targetProof!,
              createdAt: Date.now(),
            },
          }),
    }),
  );
  const {
    checkpoints: _checkpoints,
    nativeSessionId: _native,
    connectionFingerprint: _configuration,
    accountFingerprint: _account,
    historyOrderVersion: _historyOrder,
    ...view
  } = switched;
  return LocalAgentConversationSchema.parse(view);
}

export async function listAskUserSuspensions(ctx: RuntimeSessionContext, input: ConversationInput) {
  const history = await listMessages(ctx, input);
  return history.messages.flatMap((message) => {
    const pending = message.goalClarification;
    if (!pending || pending.status !== 'pending') return [];
    return [
      {
        runId: pending.runId,
        toolCallId: pending.draftId,
        questions: [
          {
            header: 'Question 1',
            question: pending.question.question,
            ...(pending.question.options.length ? { options: pending.question.options } : {}),
            selectionMode: 'single_select' as const,
          },
        ],
        question: pending.question.question,
        ...(pending.question.options.length
          ? {
              options: pending.question.options,
              selectionMode: 'single_select' as const,
            }
          : {}),
      },
    ];
  });
}

export function hasActiveRun(ctx: RuntimeSessionContext, identityId: string, conversationId: string): boolean {
  return [...ctx.runs.values()].some(
    (run) => run.identityId === identityId && run.conversationId === conversationId,
  );
}

export async function withConversationLock<T>(ctx: RuntimeSessionContext, 
  identityId: string,
  conversationId: string,
  work: () => Promise<T>,
): Promise<T> {
  const key = JSON.stringify([identityId, conversationId]);
  const previous = ctx.conversationLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = previous.then(() => current);
  ctx.conversationLocks.set(key, chained);
  await previous;
  try {
    return await work();
  } finally {
    release();
    if (ctx.conversationLocks.get(key) === chained) ctx.conversationLocks.delete(key);
  }
}
