/**
 * Browser/mobile-safe Task runtime seam (#1688 M1-B).
 *
 * Exposes only the transport-neutral module root, PowerSync repositories and the
 * shared HTTP/IPC controllers. Prisma/Express adapters stay out of this entry so
 * the Capacitor WebView bundle never pulls Node-only dependencies.
 */
export {
  createTaskPowerSyncRepositories,
  createTaskModule,
  createTaskRuntimeContribution,
  normalizeTaskRuntimeContributions,
  type TaskModuleDependencies,
  type TaskModuleInstance,
  type TaskModuleRuntimeContribution,
  type TaskModuleUseCases,
  type TaskRuntimeContributionsInput,
} from '../server/infrastructure';
export type { TaskApplicationPort } from '../server/application';
export type { ITaskOccurrenceRepository, ITaskPlanRepository } from '../server/domain/repositories';
export type { TaskWriteTransactionRunner } from '../server/application/use-cases/commands/task-write-support';
export { createTaskTransportHandlers } from '../server/transport/task.transport-handlers';
export { TaskPlanController } from '../server/transport/task-plan.controller';
export { TaskOccurrenceController } from '../server/transport/task-occurrence.controller';
export { TaskPlan } from '../server/domain/aggregates/task-plan';
export { TaskOccurrence } from '../server/domain/aggregates/task-occurrence';
