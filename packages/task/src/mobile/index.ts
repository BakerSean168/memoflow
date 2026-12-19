/**
 * Browser/mobile-safe Task runtime seam (#1688 M1-B).
 *
 * Exposes only the transport-neutral module root, PowerSync repositories and the
 * shared HTTP/IPC controllers. Imports stay file-direct so Prisma/Express
 * adapters never enter the Capacitor WebView bundle.
 */
export {
  createTaskModule,
  type TaskModuleDependencies,
  type TaskModuleInstance,
  type TaskModuleRuntimeContribution,
  type TaskModuleUseCases,
  type TaskRuntimeContributionsInput,
} from '../server/infrastructure/task.module';
export {
  createTaskPowerSyncRepositories,
  createTaskPowerSyncModule,
} from '../server/infrastructure/powersync';
export { createTaskRuntimeContribution } from '../server/infrastructure/runtime';
export { normalizeTaskRuntimeContributions } from '../server/infrastructure/normalize-runtime-contributions';
export type { TaskApplicationPort } from '../server/application/task.application.port';
export type {
  ITaskOccurrenceRepository,
  TaskPlanOccurrenceStats,
  TaskOccurrenceStatusCounts,
  TaskPlanStatsWindow,
} from '../server/domain/repositories/i-task-occurrence-repository';
export type {
  ITaskPlanRepository,
  TaskPlanPage,
  TaskPlanPageQuery,
} from '../server/domain/repositories/i-task-plan-repository';
export type { TaskWriteTransactionRunner } from '../server/application/use-cases/commands/task-write-support';
export { createTaskTransportHandlers } from '../server/transport/task.transport-handlers';
export { TaskPlanController } from '../server/transport/task-plan.controller';
export { TaskOccurrenceController } from '../server/transport/task-occurrence.controller';
export { TaskPlan } from '../server/domain/aggregates/task-plan';
export { TaskOccurrence } from '../server/domain/aggregates/task-occurrence';
