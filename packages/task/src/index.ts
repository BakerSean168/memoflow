/**
 * @memoflow/task
 *
 * Task module runtime root.
 *
 * Public task contracts are centralized in
 * `@memoflow/task-contracts`.
 * Root exports are limited to the canonical server composition root.
 * Client / API / Electron seams use dedicated subpaths.
 * Task-specific analytics, testing, and schedule orchestration seams
 * remain on their dedicated subpaths.
 */

export {
  createTaskModule,
  createTaskPowerSyncModule,
  createTaskPowerSyncRepositories,
  createTaskPrismaModule,
  createTaskPrismaRepositories,
  createTaskRuntimeContribution,
  createTaskNotificationAttentionReader,
  normalizeTaskRuntimeContributions,
  createTaskPrismaGoalOutboxRuntime,
  createTaskPowerSyncGoalOutboxRuntime,
  PrismaTaskBindingReadPort,
  PowerSyncTaskBindingReadPort,
  type TaskApplicationPort,
  type TaskGoalContextReadPort,
  type TaskGoalMeasurementReadPort,
  type TaskModuleDependencies,
  type TaskModuleInstance,
  type TaskModuleRuntimeContribution,
  type TaskModuleUseCases,
  type TaskRuntimeContributionsInput,
  type TaskRepositorySet,
  type CreateTaskPrismaModuleOptions,
  type ITaskPlanRepository,
  type ITaskOccurrenceRepository,
  TaskWorkspaceQueryService,
  type TaskWorkspaceApplicationPort,
  type TaskWorkspaceQueryServiceDependencies,
  TaskActivityReadService,
  type TaskActivityItem,
  type TaskActivityReadOptions,
  type TaskActivityReadServiceDependencies,
} from './server';
export type { TaskWriteTransactionRunner } from './server/application/use-cases/commands/task-write-support';

export { createTaskPrismaReadQueries } from './server';

export { createTaskPowerSyncReadQueries } from './server/infrastructure/adapters/powersync/task-page-reader';
export {
  createTaskPowerSyncAgentMutations,
  TaskAgentMutationError,
} from './server/infrastructure/adapters/powersync/task-agent-mutations';
export { createTaskBusinessDataPresence } from './server/infrastructure/business-data-presence';
export {
  createTaskPrismaPortableCapability,
  createTaskPowerSyncPortableCapability,
} from './server/infrastructure/task-profile-import';

export { createTaskPrismaAgentMutations } from './server/infrastructure/adapters/prisma/task-agent-mutations';

/** ADR-128 fact-sync projection seams for the PowerSync upload boundary. */
export { projectEvaluatedStatus } from './server/domain/aggregates/task-plan-lifecycle.policy';
export {
  taskGoalSettlement,
  planSettlementFacts,
} from './server/domain/services/task-goal-settlement';
export {
  TASK_PAUSE_ACTION,
  hasFiniteRecurrence,
  parseTaskPauseWindow,
} from './server/domain/services/task-pause-window';
export { taskOccurrenceSlotDate } from './server/domain/value-objects/task-occurrence-occurrence-key';
export { TaskPlanOutcomeEvaluator } from './server/domain/services/task-plan-outcome-evaluator';
export { TaskPlanSchedule } from './server/domain/value-objects/task-plan-schedule';
