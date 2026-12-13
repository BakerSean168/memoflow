import { retractTaskContributionInTransaction } from '../application/event-handlers/task-goal-progress.handler';
import type { TaskGoalSettlementSource } from '@memoflow/task-contracts';
import { ok, error } from '@memoflow/transport-contracts/result';
import { GoalReadLimitError } from './adapters/prisma/goal-prisma.repository';
import { SearchGoalPageUseCase } from '../application/use-cases/queries/search-goal-page.use-case';
/**
 * Convenience factories for Prisma-backed goal runtime composition.
 * 目标模块 Prisma 运行时组合便捷工厂。
 */

import type { UserTimeContextPort } from '@memoflow/time';
import type { Prisma, PrismaClient } from '@memoflow/database';
import {
  createGoalModule,
  type GoalModuleInstance,
  type GoalRuntimeContributionsInput,
} from './goal.module';
import {
  GoalPrismaRepository,
  GoalRecordPrismaRepository,
  PrismaGoalWriteTransactionRunner,
  PrismaGoalDeletionTransactionRunner,
  type PrismaGoalRelationCleanupFactory,
  WalletPrismaRepository,
} from './adapters/prisma';
import { PrismaHabitRepository } from './adapters/prisma/prisma-habit.repository';
import { createGoalScheduleProjectionSource } from './schedule-projection-source';
import {
  createGoalReminderFireHandler,
  goalReminderIneligibleReason,
  type GoalReminderFirePayload,
} from './goal-reminder-fire.handler';
import type { NotificationRequestedWriterPort } from '@memoflow/notification-contracts';
import type { ScheduledHandlerRegistration } from '@memoflow/schedule-contracts';
import type { GoalScheduleProjectionSource } from '../../schedule-projection';
import { createGoalTaskProgressHandler } from '../application/event-handlers';
import type { GoalDependencyReadPort } from '@memoflow/reliable-messaging-contracts';
import type {
  IHabitRepository,
  IGoalRecordRepository,
  IGoalRepository,
  IWalletRepository,
} from '../domain';
import type { GoalWriteTransactionRunner } from '../application/use-cases/commands/goal-write-support';

/**
 * Host-facing goal repository set.
 * 面向宿主暴露的目标仓储集合。
 *
 * Represents the repository Ports that persistence adapters must satisfy.
 * Concrete adapter classes never cross this seam — hosts consume repositories
 * only through these interfaces.
 *
 * 表示持久化适配器必须满足的仓储 Port。
 * 具体适配器类从不越过该 seam——宿主只能通过这些接口使用仓储。
 *
 * `habitRepository` is optional because PowerSync has no habit adapter;
 * only the Prisma lane supplies it.
 * `habitRepository` 是可选的，因为 PowerSync 没有习惯适配器；仅 Prisma 一条线提供它。
 *
 * `walletRepository` remains optional because PowerSync has no Wallet adapter.
 */
export interface GoalRepositorySet {
  readonly goalRepository: IGoalRepository;
  readonly goalRecordRepository: IGoalRecordRepository;
  readonly goalWriteTransactionRunner: GoalWriteTransactionRunner;
  readonly habitRepository?: IHabitRepository;
  /** R7：钱包仓储（仅 Prisma 提供）/ Wallet repository (Prisma lane only). */
  readonly walletRepository?: IWalletRepository;
}

/**
 * Creates a Prisma-backed goal module instance.
 * 创建基于 Prisma 的目标模块实例。
 *
 * Convenience root kept for in-package reuse / rollback; delegates to
 * createGoalPrismaRepositories() plus the canonical module assembly.
 *
 * 便捷组合根，保留用于包内复用与回滚；委托给
 * createGoalPrismaRepositories() 与规范化模块装配。
 *
 * @param db - Prisma client owned by the host runtime. 宿主运行时持有的 Prisma client。
 * @param options - Host wiring options: the required Task -> Goal read port and optional runtime contributions.
 *                  宿主接线选项：必需的 Task -> Goal 读取端口与可选运行时贡献。
 * @returns GoalModuleInstance with Prisma-backed repositories attached.
 *          返回挂载 Prisma 仓储的目标模块实例。
 */
export function createGoalPrismaModule(
  db: PrismaClient,
  options: {
    runtimeContributions?: GoalRuntimeContributionsInput;
    /** Required: W0 GoalDependencyReadPort implementation (provided by the Task package). */
    taskBindingReadPort: GoalDependencyReadPort;
    /** Required because the Prisma lane enables Habit. */
    userTimeContextPort: UserTimeContextPort;
    /** Shared Relation supplies a transaction-scoped cleanup adapter. */
    relationCleanupFactory: PrismaGoalRelationCleanupFactory;
  },
): GoalModuleInstance {
  if (!options?.taskBindingReadPort) {
    throw new Error('[FAIL-CLOSED] createGoalPrismaModule requires options.taskBindingReadPort');
  }
  if (!options?.userTimeContextPort) {
    throw new Error('[FAIL-CLOSED] createGoalPrismaModule requires options.userTimeContextPort');
  }
  if (!options?.relationCleanupFactory) {
    throw new Error('[FAIL-CLOSED] createGoalPrismaModule requires options.relationCleanupFactory');
  }
  const {
    goalRepository,
    goalRecordRepository,
    goalWriteTransactionRunner,
    habitRepository,
    walletRepository,
  } = createGoalPrismaRepositories(db);
  return createGoalModule({
    goalRepository,
    goalRecordRepository,
    goalWriteTransactionRunner,
    goalDeletionTransactionRunner: new PrismaGoalDeletionTransactionRunner(
      db,
      options.relationCleanupFactory,
    ),
    taskBindingReadPort: options.taskBindingReadPort,
    userTimeContextPort: options.userTimeContextPort,
    runtimeContributions: options?.runtimeContributions,
    habitRepository,
    walletRepository,
  });
}

/**
 * Creates Prisma-backed goal repositories.
 * 创建基于 Prisma 的目标仓储。
 *
 * Host-level composition ingredient: selects the Prisma adapters and returns the
 * repository Port shape. Includes the transaction runner and the optional habit
 * repository (R4), completing the full GoalRepositorySet.
 *
 * 宿主级组合原料：选择 Prisma 适配器并返回仓储 Port 形状。
 * 包含事务运行器与可选习惯仓储（R4），补全完整的 GoalRepositorySet。
 *
 * @param db - Prisma client owned by the host runtime. 宿主运行时持有的 Prisma client。
 * @returns Repository set backed by the Prisma adapters. 基于 Prisma 适配器的仓储集合。
 */
export function createGoalPrismaRepositories(db: PrismaClient): GoalRepositorySet {
  return {
    goalRepository: new GoalPrismaRepository(db),
    goalRecordRepository: new GoalRecordPrismaRepository(db),
    goalWriteTransactionRunner: new PrismaGoalWriteTransactionRunner(db),
    // R4：习惯仓储（Habit 模块）
    habitRepository: new PrismaHabitRepository(db),
    // R7：钱包仓储（Wallet 外部模块）
    walletRepository: new WalletPrismaRepository(db),
  };
}

export function createGoalPrismaDeletionTransactionRunner(
  db: PrismaClient,
  relationCleanupFactory: PrismaGoalRelationCleanupFactory,
): PrismaGoalDeletionTransactionRunner {
  return new PrismaGoalDeletionTransactionRunner(db, relationCleanupFactory);
}

/** Host-level Task -> Goal integration handler backed by one Goal transaction. */
export async function retractTaskContributionPrisma(
  tx: Prisma.TransactionClient,
  identityId: string,
  source: TaskGoalSettlementSource,
): Promise<void> {
  await retractTaskContributionInTransaction(
    new GoalPrismaRepository(tx),
    new GoalRecordPrismaRepository(tx),
    identityId,
    source,
  );
}

export function createGoalTaskProgressPrismaHandler(db: PrismaClient) {
  const repositories = createGoalPrismaRepositories(db);
  return createGoalTaskProgressHandler(
    repositories.goalRepository,
    repositories.goalRecordRepository,
    repositories.goalWriteTransactionRunner,
  );
}

export function createGoalPrismaScheduleProjectionSource(
  db: PrismaClient,
  userTimeContextPort: UserTimeContextPort,
): GoalScheduleProjectionSource {
  const repositories = createGoalPrismaRepositories(db);

  return createGoalScheduleProjectionSource({
    goalRepository: repositories.goalRepository,
    userTimeContextPort,
  });
}

export function createGoalPrismaReminderFireHandler(
  db: PrismaClient,
  requestedWriter: NotificationRequestedWriterPort,
  runCloudReminder?: <T>(
    identityId: string,
    run: (options: { txClient: unknown }) => Promise<T>,
  ) => Promise<T | null>,
): ScheduledHandlerRegistration<GoalReminderFirePayload> {
  const registration = createGoalReminderFireHandler({
    goalRepository: new GoalPrismaRepository(db),
    requestedWriter,
  });
  if (!runCloudReminder) return registration;
  return {
    ...registration,
    handler: {
      async execute(context) {
        return (
          (await runCloudReminder(context.identityId, ({ txClient }) =>
            createGoalReminderFireHandler({
              goalRepository: new GoalPrismaRepository(txClient as Prisma.TransactionClient),
              requestedWriter: {
                enqueueNotificationRequested: (request) =>
                  requestedWriter.enqueueNotificationRequested(request, { txClient }),
              },
            }).handler.execute(context),
          )) ?? { status: 'skipped', reason: 'Goal reminders moved to Desktop' }
        );
      },
    },
  };
}

export async function readEligibleGoalReminder(
  tx: Prisma.TransactionClient,
  identityId: string,
  goalId: string,
  trigger: Pick<GoalReminderFirePayload, 'triggerType' | 'triggerValue'>,
) {
  const locked = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM goals WHERE id = ${goalId} AND identity_id = ${identityId}
    FOR NO KEY UPDATE
  `;
  if (locked.length !== 1) return { owned: false } as const;
  const goal = await new GoalPrismaRepository(tx).findByIdForIdentity(identityId, goalId);
  const dto = goal?.toServerDTO(true) ?? null;
  return {
    owned: true,
    eligible: goalReminderIneligibleReason(dto, trigger) ? null : dto,
  } as const;
}

export type { PrismaGoalRelationCleanupFactory };

/**
 * Creates the bounded hosted Goal application queries.
 * @param db - Host-owned PostgreSQL client.
 * @returns Get/page queries with owner resource and database deadline enforcement.
 */
export function createGoalPrismaPageQuery(db: PrismaClient) {
  async function bounded<T>(
    operation: (reader: GoalPrismaRepository) => Promise<T>,
    budget?: { deadlineAt: number; signal: AbortSignal },
  ) {
    const remaining = Math.min(
      30000,
      Math.max(1, (budget?.deadlineAt ?? Date.now() + 30000) - Date.now()),
    );
    if (budget?.signal.aborted) return error('TIMEOUT', 'Goal read cancelled');
    try {
      return await db.$transaction(
        async (tx) => {
          if (budget?.signal.aborted) return error('TIMEOUT', 'Goal read cancelled');
          const queryRemaining = Math.max(
            1,
            (budget?.deadlineAt ?? Date.now() + 30000) - Date.now(),
          );
          await tx.$executeRaw`SELECT set_config('statement_timeout', ${String(Math.min(remaining, queryRemaining))}, true)`;
          const result = await operation(new GoalPrismaRepository(tx));
          if (budget?.signal.aborted) return error('TIMEOUT', 'Goal read cancelled');
          return result;
        },
        {
          isolationLevel: 'RepeatableRead',
          timeout: remaining,
          maxWait: Math.min(remaining, 2000),
        },
      );
    } catch (cause) {
      if (cause instanceof GoalReadLimitError)
        return error('RESPONSE_TOO_LARGE', 'Goal projection exceeds owner limits');
      if (budget?.signal.aborted || Date.now() >= (budget?.deadlineAt ?? Infinity))
        return error('TIMEOUT', 'Goal read deadline exceeded');
      throw cause;
    }
  }
  return {
    searchGoalPage: (
      identityId: string,
      input: unknown,
      budget?: { deadlineAt: number; signal: AbortSignal },
    ) => bounded((reader) => new SearchGoalPageUseCase(reader).execute(identityId, input), budget),
    getGoal: (
      identityId: string,
      id: string,
      budget?: { deadlineAt: number; signal: AbortSignal },
    ) => bounded(async (reader) => ok(await reader.readBoundedById(identityId, id)), budget),
  };
}
