import { retractTaskContributionInTransaction } from '../application/event-handlers/task-goal-progress.handler';
import type { TaskGoalSettlementSource } from '@memoflow/task-contracts';
/**
 * Convenience factory — PowerSync-backed goal module for Electron.
 * 便捷工厂 — 基于 PowerSync 的 Electron 目标模块。
 *
 * Goal-owned PowerSync adapter boundary; no synthetic reference feature dependency.
 */

import type { UserTimeContextPort } from '@memoflow/time';
import {
  createGoalModule,
  type GoalModuleInstance,
  type GoalRuntimeContributionsInput,
} from './goal.module';
import { GoalPowerSyncRepository } from './adapters/powersync/goal-powersync.repository';
import { GoalRecordPowerSyncRepository } from './adapters/powersync/goal-record-powersync.repository';
import { PowerSyncGoalWriteTransactionRunner } from './adapters/powersync/powersync-goal-write-transaction-runner';
import {
  PowerSyncGoalDeletionTransactionRunner,
  type PowerSyncGoalRelationCleanupFactory,
} from './adapters/powersync/powersync-goal-deletion-transaction-runner';
import type { IElectronDatabase, IElectronDatabaseTransaction } from '@memoflow/desktop-contracts';
import { createGoalScheduleProjectionSource } from './schedule-projection-source';
import {
  createGoalReminderFireHandler,
  type GoalReminderFirePayload,
} from './goal-reminder-fire.handler';
import type {
  NotificationChannelType,
  NotificationRequestedWriterPort,
} from '@memoflow/notification-contracts';
import type { ScheduledHandlerRegistration } from '@memoflow/schedule-contracts';
import type { GoalScheduleProjectionSource } from '../../schedule-projection';
import { createGoalTaskProgressHandler } from '../application/event-handlers';
import type { GoalDependencyReadPort } from '@memoflow/reliable-messaging-contracts';
import type { GoalRepositorySet } from './prisma';

/**
 * Creates a PowerSync-backed goal module instance.
 * 创建基于 PowerSync 的目标模块实例。
 *
 * Convenience root kept for in-package reuse / rollback; delegates to
 * createGoalPowerSyncRepositories() plus the canonical module assembly.
 *
 * 便捷组合根，保留用于包内复用与回滚；委托给
 * createGoalPowerSyncRepositories() 与规范化模块装配。
 *
 * @param db - Electron database adapter owned by the desktop main runtime. 桌面主进程持有的 Electron 数据库适配器。
 * @param options - Host wiring options: the required Task -> Goal read port and optional runtime contributions.
 *                  宿主接线选项：必需的 Task -> Goal 读取端口与可选运行时贡献。
 * @returns GoalModuleInstance with PowerSync-backed repositories attached.
 *          返回挂载 PowerSync 仓储的目标模块实例。
 */
export function createGoalPowerSyncModule(
  db: IElectronDatabase,
  options: {
    runtimeContributions?: GoalRuntimeContributionsInput;
    /** Required: W0 GoalDependencyReadPort implementation (provided by the Task package). */
    taskBindingReadPort: GoalDependencyReadPort;
    userTimeContextPort: UserTimeContextPort;
    /** Shared Relation supplies a transaction-scoped cleanup adapter. */
    relationCleanupFactory: PowerSyncGoalRelationCleanupFactory;
  },
): GoalModuleInstance {
  if (!options?.taskBindingReadPort) {
    throw new Error('[FAIL-CLOSED] createGoalPowerSyncModule requires options.taskBindingReadPort');
  }
  if (!options?.userTimeContextPort) {
    throw new Error('[FAIL-CLOSED] createGoalPowerSyncModule requires options.userTimeContextPort');
  }
  if (!options?.relationCleanupFactory) {
    throw new Error(
      '[FAIL-CLOSED] createGoalPowerSyncModule requires options.relationCleanupFactory',
    );
  }
  const { goalRepository, goalRecordRepository, goalWriteTransactionRunner } =
    createGoalPowerSyncRepositories(db);
  return createGoalModule({
    goalRepository,
    goalRecordRepository,
    goalWriteTransactionRunner,
    goalDeletionTransactionRunner: new PowerSyncGoalDeletionTransactionRunner(
      db,
      options.relationCleanupFactory,
    ),
    taskBindingReadPort: options.taskBindingReadPort,
    userTimeContextPort: options.userTimeContextPort,
    runtimeContributions: options?.runtimeContributions,
  });
}

/**
 * Creates PowerSync-backed goal repositories.
 * 创建基于 PowerSync 的目标仓储。
 *
 * Electron counterpart of createGoalPrismaRepositories(): selects the PowerSync
 * adapters and returns the same repository Port shape, so the transport-neutral
 * createGoalModule() is host-agnostic. PowerSync has no habit adapter, so
 * `habitRepository` stays undefined.
 *
 * 与 createGoalPrismaRepositories() 对应的 Electron 版本：选择 PowerSync 适配器并返回
 * 相同的仓储 Port 形状，从而让 transport-neutral 的 createGoalModule() 与宿主技术无关。
 * PowerSync 没有习惯适配器，因此 `habitRepository` 保持未提供。
 *
 * @param db - Electron database adapter owned by the desktop main runtime. 桌面主进程持有的 Electron 数据库适配器。
 * @returns Repository set backed by the PowerSync adapters. 基于 PowerSync 适配器的仓储集合。
 */
export function createGoalPowerSyncRepositories(db: IElectronDatabase): GoalRepositorySet {
  return {
    goalRepository: new GoalPowerSyncRepository(db),
    goalRecordRepository: new GoalRecordPowerSyncRepository(db),
    goalWriteTransactionRunner: new PowerSyncGoalWriteTransactionRunner(db),
  };
}

export function createGoalPowerSyncDeletionTransactionRunner(
  db: IElectronDatabase,
  relationCleanupFactory: PowerSyncGoalRelationCleanupFactory,
): PowerSyncGoalDeletionTransactionRunner {
  return new PowerSyncGoalDeletionTransactionRunner(db, relationCleanupFactory);
}

export function createGoalPowerSyncScheduleProjectionSource(
  db: IElectronDatabase,
  userTimeContextPort: UserTimeContextPort,
): GoalScheduleProjectionSource {
  return createGoalScheduleProjectionSource({
    goalRepository: createGoalPowerSyncRepositories(db).goalRepository,
    userTimeContextPort,
  });
}

/** Desktop Task -> Goal integration handler backed by one PowerSync transaction. */
export async function retractTaskContributionPowerSync(
  tx: IElectronDatabaseTransaction,
  identityId: string,
  source: TaskGoalSettlementSource,
): Promise<void> {
  await retractTaskContributionInTransaction(
    new GoalPowerSyncRepository(tx, undefined, true),
    new GoalRecordPowerSyncRepository(tx),
    identityId,
    source,
  );
}

export function createGoalTaskProgressPowerSyncHandler(db: IElectronDatabase) {
  const repositories = createGoalPowerSyncRepositories(db);
  return createGoalTaskProgressHandler(
    repositories.goalRepository,
    repositories.goalRecordRepository,
    repositories.goalWriteTransactionRunner,
  );
}

export function createGoalPowerSyncReminderFireHandler(
  db: IElectronDatabase,
  requestedWriter: NotificationRequestedWriterPort,
  deliveryChannel?: NotificationChannelType,
): ScheduledHandlerRegistration<GoalReminderFirePayload> {
  return createGoalReminderFireHandler({
    goalRepository: createGoalPowerSyncRepositories(db).goalRepository,
    requestedWriter,
    deliveryChannel,
  });
}

export { GoalPowerSyncRepository, GoalRecordPowerSyncRepository };

export type { PowerSyncGoalRelationCleanupFactory };
