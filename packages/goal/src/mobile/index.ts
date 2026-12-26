/**
 * Browser/mobile-safe Goal runtime seam (#1689 M2).
 *
 * Exposes only the transport-neutral module root, the PowerSync repositories
 * and the shared transport handler/controller. Every export is imported from
 * its concrete module — NOT the `server/infrastructure` barrel — so the Prisma
 * adapters, `@memoflow/database` and Express never enter the Capacitor WebView
 * bundle.
 */
export {
  createGoalModule,
  normalizeGoalRuntimeContributions,
} from '../server/infrastructure/goal.module';
export type {
  GoalModuleDependencies,
  GoalModuleInstance,
  GoalModuleRuntimeContribution,
  GoalModuleUseCases,
  GoalRuntimeContributionsInput,
} from '../server/infrastructure/goal.module';
export {
  createGoalPowerSyncRepositories,
  createGoalTaskProgressPowerSyncHandler,
  retractTaskContributionPowerSync,
  createGoalPowerSyncDeletionTransactionRunner,
} from '../server/infrastructure/powersync';
export type { PowerSyncGoalRelationCleanupFactory } from '../server/infrastructure/powersync';
export { createGoalRuntimeContribution } from '../server/infrastructure/runtime/goal.runtime';
export type { GoalApplicationPort } from '../server/application/goal.application.port';
export type {
  IGoalRepository,
  IGoalRecordRepository,
  IWalletRepository,
  IHabitRepository,
} from '../server/domain';
export type { GoalWriteTransactionRunner } from '../server/application/use-cases/commands/goal-write-support';
export type {
  GoalDeletionTransactionContext,
  GoalDeletionTransactionRunner,
} from '../server/application/use-cases/commands/goal-deletion-support';
export { createGoalTransportHandlers } from '../server/transport/goal.transport-handlers';
export { GoalController } from '../server/transport/goal.controller';
export { Goal } from '../server/domain/aggregates/goal';
export { GoalRecord } from '../server/domain/aggregates/goal-record';
export {
  GoalWorkspaceQueryService,
  type GoalWorkspaceQueryServiceDependencies,
} from '../server/application/services/goal-workspace-query.service';
export { createGoalLocalReminderPowerSync } from '../server/infrastructure/goal-local-reminder.powersync';
export type {
  GoalLocalReminderConsumption,
  GoalLocalReminderCutoverReader,
  GoalLocalReminderOptions,
} from '../server/infrastructure/goal-local-reminder.powersync';
