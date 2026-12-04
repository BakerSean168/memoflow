import type {
  ScheduledHandlerRegistration,
  ScheduledHandlerResult,
  ScheduledInvocationContext,
  SchedulingPort,
} from '@memoflow/schedule-contracts';
import type { GoalScheduleProjectionSource } from '@memoflow/goal/schedule-projection';
import type { IScheduledInvocationRepository } from '@memoflow/scheduler';
import type { TaskScheduleProjectionSource } from '@memoflow/task/schedule-projection';
import type { ProjectionRepairMetricsReader } from './projection-repair';
import type { RuntimeContribution } from './runtime-contribution';

export interface ScheduleOrchestrationProjectionDeps<TSource> {
  readonly source: TSource;
}

export interface ScheduleOrchestrationSchedulerDeps {
  readonly invocationRepository: IScheduledInvocationRepository;
}

/** Composition-only registration surface; Scheduler core remains feature-neutral. */
export interface ScheduleOrchestrationHandlerRegistry {
  register<TPayload>(registration: ScheduledHandlerRegistration<TPayload>): void;
  has(handlerKey: string): boolean;
  keys(): readonly string[];
  execute(context: ScheduledInvocationContext): Promise<ScheduledHandlerResult>;
}

export interface ScheduleOrchestrationModule {
  reconcileImportedProfile(identityId: string): Promise<boolean>;
  readonly projectionRuntime: RuntimeContribution;
  /** Cumulative startup/manual durable repair outcomes for Task and Goal. */
  readonly projectionRepairMetrics: ProjectionRepairMetricsReader;
  readonly schedulingPort: SchedulingPort;
  readonly handlerRegistry: ScheduleOrchestrationHandlerRegistry;
}

export interface CreateScheduleOrchestrationModuleOptions {
  readonly scheduler: ScheduleOrchestrationSchedulerDeps;
  readonly taskProjection: ScheduleOrchestrationProjectionDeps<TaskScheduleProjectionSource> & {
    readonly scopeCloudReconcile?: (port: SchedulingPort) => SchedulingPort;
  };
  readonly goalProjection: ScheduleOrchestrationProjectionDeps<GoalScheduleProjectionSource>;
}
