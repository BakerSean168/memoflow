/**
 * Browser/mobile-safe Task runtime seam (#1688 M1-B).
 *
 * Exposes only the transport-neutral module root, the PowerSync repositories and
 * the shared HTTP/IPC controllers. Every export is imported from its concrete
 * module — NOT the `server/infrastructure` barrel — so the Prisma adapters,
 * `@memoflow/database` and Express never enter the Capacitor WebView bundle.
 */
export { createTaskModule } from '../server/infrastructure/task.module';
export type {
  TaskModuleDependencies,
  TaskModuleInstance,
  TaskModuleRuntimeContribution,
  TaskModuleUseCases,
  TaskRuntimeContributionsInput,
} from '../server/infrastructure/task.module';
export { TaskWorkspaceQueryService } from '../server/application/services/task-workspace-query.service';
export {
  createTaskPowerSyncRepositories,
  createTaskPowerSyncGoalOutboxRuntime,
  createTaskPowerSyncGoalOutboxDispatcher,
} from '../server/infrastructure/powersync';
export { PowerSyncTaskBindingReadPort } from '../server/infrastructure/adapters/powersync/powersync-task-binding-read-port';
export { createTaskRuntimeContribution } from '../server/infrastructure/runtime/task.runtime';
export { normalizeTaskRuntimeContributions } from '../server/infrastructure/normalize-runtime-contributions';
export type { TaskApplicationPort } from '../server/application';
export type { ITaskOccurrenceRepository, ITaskPlanRepository } from '../server/domain/repositories';
export type { TaskWriteTransactionRunner } from '../server/application/use-cases/commands/task-write-support';
export { createTaskTransportHandlers } from '../server/transport/task.transport-handlers';
export { TaskPlanController } from '../server/transport/task-plan.controller';
export { TaskOccurrenceController } from '../server/transport/task-occurrence.controller';
export { TaskPlan } from '../server/domain/aggregates/task-plan';
export { TaskOccurrence } from '../server/domain/aggregates/task-occurrence';
export { createTaskLocalReminderPowerSync } from '../server/infrastructure/task-local-reminder.powersync';
export type {
  TaskLocalReminderConsumption,
  TaskLocalReminderCutoverReader,
  TaskLocalReminderOptions,
} from '../server/infrastructure/task-local-reminder.powersync';
