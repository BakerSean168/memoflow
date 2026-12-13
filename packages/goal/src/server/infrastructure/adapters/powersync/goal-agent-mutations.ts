import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { IElectronDatabase, IElectronDatabaseTransaction } from '@memoflow/desktop-contracts';
import type { ExecutionContext } from '@memoflow/transport-contracts';
import {
  GoalAgentCreateSchema,
  GoalAgentUpdateSchema,
  GoalAgentKeyResultCreateSchema,
  GoalAgentKeyResultUpdateSchema,
  GoalAgentReceiptSchema,
  type GoalAgentReceipt,
  type GoalMutationReceipt,
} from '@memoflow/goal-contracts';
import type { Result } from '@memoflow/transport-contracts/result';
import { encodeIsoInstant } from '@memoflow/time';
import {
  createPowerSyncAgentDraftStore,
  type AgentDraftReview,
  type IEventBus,
} from '@memoflow/patterns';
import { GoalPolicy } from '../../../domain';
import { CreateGoalUseCase } from '../../../application/use-cases/commands/create-goal.use-case';
import { UpdateGoalUseCase } from '../../../application/use-cases/commands/update-goal.use-case';
import { AddGoalKeyResultUseCase } from '../../../application/use-cases/commands/add-goal-key-result.use-case';
import { UpdateGoalKeyResultUseCase } from '../../../application/use-cases/commands/update-goal-key-result.use-case';
import { createInlineGoalWriteTransactionRunner } from '../../../application/use-cases/commands/goal-write-support';
import { GoalPowerSyncRepository } from './goal-powersync.repository';
import { GoalRecordPowerSyncRepository } from './goal-record-powersync.repository';
import { PowerSyncGoalReliableOperationAdapter } from './powersync-goal-reliable-operation.adapter';
import {
  BufferedGoalWriteEventBus,
  committedGoalWriteEventBus,
} from '../goal-write-buffered-event-bus';

type CreateInput = z.infer<typeof GoalAgentCreateSchema>;
export interface GoalAgentMutationAuthority {
  readonly connectionId: string;
  /** Apply the current host's intent policy to the actual immutable create payload. */
  assertCreateAllowed?(goal: CreateInput['goal']): void;
  /** The host must revalidate its current authority using this owner transaction. */
  authorize(tx: IElectronDatabaseTransaction): Promise<void>;
}
export class GoalAgentMutationError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}
const ReceiptRowSchema = z.object({ input_digest: z.string(), result_json: z.string() });
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** External writes enter the existing Goal use cases in one real owner transaction. */
export function createGoalPowerSyncAgentMutations(
  db: IElectronDatabase,
  events: IEventBus = committedGoalWriteEventBus,
) {
  const drafts = createPowerSyncAgentDraftStore<CreateInput>(
    'goal',
    (input) => GoalAgentCreateSchema.parse(input),
    GoalAgentMutationError,
  );
  async function mutate<T extends { idempotencyKey: string }>(
    source: T | ((tx: IElectronDatabaseTransaction) => Promise<{ input: T; replayOnly: boolean }>),
    capability: string,
    cx: ExecutionContext,
    authority: GoalAgentMutationAuthority,
    work: (
      tx: IElectronDatabaseTransaction,
      buffered: BufferedGoalWriteEventBus,
      input: T,
    ) => Promise<Result<GoalMutationReceipt>>,
  ): Promise<GoalAgentReceipt> {
    if (!cx.identityId || !authority.connectionId) throw new GoalAgentMutationError('FORBIDDEN');

    const buffered = new BufferedGoalWriteEventBus();
    const receipt = await db.writeTransaction(async (tx) => {
      await authority.authorize(tx);
      const { input, replayOnly } =
        typeof source === 'function' ? await source(tx) : { input: source, replayOnly: false };
      const receiptId = hash([
        cx.identityId,
        authority.connectionId,
        capability,
        input.idempotencyKey,
      ]);
      const digest = hash(input);
      const row = await tx.getOptional<unknown>(
        'SELECT input_digest, result_json FROM goal_operation_receipts WHERE id = ? AND identity_id = ?',
        [receiptId, cx.identityId],
      );
      if (row) {
        const saved = ReceiptRowSchema.parse(row);
        if (saved.input_digest !== digest) throw new GoalAgentMutationError('CONFLICT');
        return GoalAgentReceiptSchema.parse(JSON.parse(saved.result_json));
      }
      if (replayOnly) throw new GoalAgentMutationError('CONFLICT');
      const result = await work(tx, buffered, input);
      // A rejected owner operation must roll back any writes it made before
      // returning Result; its failure is never persisted as a success receipt.
      if (!result.ok) throw new GoalAgentMutationError(result.error.code);
      const saved = GoalAgentReceiptSchema.parse({ receiptId, result: result.data });
      await tx.execute(
        'INSERT INTO goal_operation_receipts (id,idempotency_key,operation_id,identity_id,source,occurrence_key,status,created_at,connection_id,capability,input_digest,result_json) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
        [
          receiptId,
          receiptId,
          receiptId,
          cx.identityId,
          'external_agent',
          input.idempotencyKey,
          'succeeded',
          encodeIsoInstant(Date.now()),
          authority.connectionId,
          capability,
          digest,
          JSON.stringify(saved),
        ],
      );
      return saved;
    });
    await buffered.flush(events);
    return receipt;
  }
  function owner(tx: IElectronDatabaseTransaction, buffered: BufferedGoalWriteEventBus) {
    const goalRepository = new GoalPowerSyncRepository(tx, buffered, true);
    const goalRecordRepository = new GoalRecordPowerSyncRepository(tx);
    const runner = createInlineGoalWriteTransactionRunner(
      { goalRepository, goalRecordRepository },
      new PowerSyncGoalReliableOperationAdapter(tx),
    );
    return {
      create: new CreateGoalUseCase(goalRepository, new GoalPolicy(), runner, goalRecordRepository),
      update: new UpdateGoalUseCase(goalRepository, new GoalPolicy(), runner),
      addKr: new AddGoalKeyResultUseCase(goalRepository, new GoalPolicy()),
      updateKr: new UpdateGoalKeyResultUseCase(
        goalRepository,
        new GoalPolicy(),
        goalRecordRepository,
      ),
    };
  }
  function assertCreateAllowed(parsed: CreateInput, authority: GoalAgentMutationAuthority) {
    authority.assertCreateAllowed?.(parsed.goal);
  }

  function create(
    source: CreateInput | AgentDraftReview,
    cx: ExecutionContext,
    authority: GoalAgentMutationAuthority,
  ) {
    const resolve = async (tx: IElectronDatabaseTransaction) => {
      const resolved =
        'draftId' in source
          ? await drafts(tx, cx.identityId, authority.connectionId).consume(source)
          : { input: source, replayOnly: false };
      assertCreateAllowed(resolved.input, authority);
      return resolved;
    };
    return mutate<CreateInput>(resolve, 'goal.create.v1', cx, authority, (tx, buffered, parsed) =>
      owner(tx, buffered).create.execute(parsed.goal, cx),
    );
  }

  return {
    async listDrafts(cx: ExecutionContext, authority: GoalAgentMutationAuthority) {
      return db.writeTransaction(async (tx) => {
        await authority.authorize(tx);
        return drafts(tx, cx.identityId, authority.connectionId).list();
      });
    },
    async discardDraft(
      input: AgentDraftReview,
      cx: ExecutionContext,
      authority: GoalAgentMutationAuthority,
    ) {
      return db.writeTransaction(async (tx) => {
        await authority.authorize(tx);
        return drafts(tx, cx.identityId, authority.connectionId).discard(input);
      });
    },
    async saveDraft(input: unknown, cx: ExecutionContext, authority: GoalAgentMutationAuthority) {
      const parsed = GoalAgentCreateSchema.parse(input);
      return db.writeTransaction(async (tx) => {
        await authority.authorize(tx);
        assertCreateAllowed(parsed, authority);
        return drafts(tx, cx.identityId, authority.connectionId).save(parsed);
      });
    },
    applyDraft(
      review: AgentDraftReview,
      cx: ExecutionContext,
      authority: GoalAgentMutationAuthority,
    ) {
      return create(review, cx, authority);
    },
    createKeyResult(input: unknown, cx: ExecutionContext, authority: GoalAgentMutationAuthority) {
      const parsed = GoalAgentKeyResultCreateSchema.parse(input);
      const { calculationMethod, ...keyResult } = parsed.keyResult;
      return mutate(parsed, 'goal.key-result.create.v1', cx, authority, (tx, buffered) =>
        owner(tx, buffered).addKr.execute(parsed.goalId, cx.identityId, {
          ...keyResult,
          aggregationMethod: calculationMethod,
        }),
      );
    },
    updateKeyResult(input: unknown, cx: ExecutionContext, authority: GoalAgentMutationAuthority) {
      const parsed = GoalAgentKeyResultUpdateSchema.parse(input);
      const { calculationMethod, description, unit, ...changes } = parsed.changes;
      return mutate(parsed, 'goal.key-result.update.v1', cx, authority, (tx, buffered) =>
        owner(tx, buffered).updateKr.execute(parsed.goalId, cx.identityId, parsed.keyResultId, {
          ...changes,
          aggregationMethod: calculationMethod,
          description,
          unit,
        }),
      );
    },
    create(input: unknown, cx: ExecutionContext, authority: GoalAgentMutationAuthority) {
      return create(GoalAgentCreateSchema.parse(input), cx, authority);
    },
    update(input: unknown, cx: ExecutionContext, authority: GoalAgentMutationAuthority) {
      const parsed = GoalAgentUpdateSchema.parse(input);
      return mutate(parsed, 'goal.update.v1', cx, authority, (tx, buffered) =>
        owner(tx, buffered).update.execute(parsed.goalId, cx.identityId, parsed.changes),
      );
    },
  };
}
