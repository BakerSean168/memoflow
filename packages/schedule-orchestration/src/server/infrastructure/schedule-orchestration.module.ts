import type { GoalScheduleProjectionEventMap } from '@memoflow/goal/schedule-projection';
import { GOAL_SCHEDULING_OWNER_TYPE } from '@memoflow/goal/schedule-projection';

import type { TaskScheduleProjectionEventMap } from '@memoflow/task/schedule-projection';
import { TASK_SCHEDULING_OWNER_TYPE } from '@memoflow/task/schedule-projection';
import { createTypedEventSubscriber, eventBus } from '@memoflow/utils/domain';
import {
  ScheduledHandlerRegistry,
  createScheduledInvocationSchedulingPort,
} from '@memoflow/scheduler';
import type {
  CreateScheduleOrchestrationModuleOptions,
  ScheduleOrchestrationModule,
} from '../../ports/projection';
import {
  defineProjectionRepairLane,
  type ProjectionRepairLane,
} from '../../runtime/projection-repair-runtime';
import { createCompositeRuntimeContribution } from '../../runtime/composite-runtime';
import { createGoalProjectionRuntime } from '../../runtime/goal-projection-runtime';
import { createProjectionRepairRuntime } from '../../runtime/projection-repair-runtime';
import { createTaskProjectionRuntime } from '../../runtime/task-projection-runtime';

/**
 * System scheduling composition after routine-local slice 6.
 *
 * Legacy Reminder projection/execution is deliberately absent. Only Task and
 * Goal keep a cloud Scheduler lane. Routine was retired from Scheduler
 * projection, repair and execution: the cloud stores Routine definitions and
 * completion facts but no longer schedules, materializes or delivers Routine
 * reminders. Desktop generates those locally.
 */
export function createScheduleOrchestrationModule(
  options: CreateScheduleOrchestrationModuleOptions,
): ScheduleOrchestrationModule {
  const invocationRepository = options.scheduler.invocationRepository;
  const schedulingPort = createScheduledInvocationSchedulingPort(invocationRepository);
  const handlerRegistry = new ScheduledHandlerRegistry();
  const taskSchedulingPort =
    options.taskProjection.scopeCloudReconcile?.(schedulingPort) ?? schedulingPort;

  const goalSchedulingPort =
    options.goalProjection.scopeCloudReconcile?.(schedulingPort) ?? schedulingPort;

  const incrementalRuntimes = [
    createTaskProjectionRuntime({
      source: options.taskProjection.source,
      schedulingPort: taskSchedulingPort,
      taskEvents: createTypedEventSubscriber<TaskScheduleProjectionEventMap>(eventBus),
    }),
    createGoalProjectionRuntime({
      source: options.goalProjection.source,
      schedulingPort: goalSchedulingPort,
      goalEvents: createTypedEventSubscriber<GoalScheduleProjectionEventMap>(eventBus),
    }),
  ];

  const repairLanes: ProjectionRepairLane[] = [
    defineProjectionRepairLane<{ planId: string; identityId: string }>({
      source: 'task',
      enumerate: () => options.taskProjection.source.listPlanRefs(),
      describe: (ref) => `${ref.identityId}/${ref.planId}`,
      repair: async (ref) => {
        const plan = await options.taskProjection.source.buildPlanProjection(
          ref.planId,
          ref.identityId,
        );
        return taskSchedulingPort.reconcile(plan.owner, plan.desired);
      },
      buildOwner: (ref) => options.taskProjection.source.buildPlanOwner(ref.planId, ref.identityId),
      listSchedulerOwners: () => invocationRepository.listOwnersByType(TASK_SCHEDULING_OWNER_TYPE),
      removeOwner: (owner) => schedulingPort.removeOwner(owner),
      describeOwner: (owner) => `${owner.identityId}/${owner.id}`,
    }),
    defineProjectionRepairLane<{ goalId: string; identityId: string }>({
      source: 'goal',
      enumerate: () => options.goalProjection.source.listGoalRefs(),
      describe: (ref) => `${ref.identityId}/${ref.goalId}`,
      repair: async (ref) => {
        const plan = await options.goalProjection.source.buildGoalPlan(ref.goalId, ref.identityId);
        return goalSchedulingPort.reconcile(plan.owner, plan.desired);
      },
      buildOwner: (ref) => options.goalProjection.source.buildGoalOwner(ref.goalId, ref.identityId),
      listSchedulerOwners: () => invocationRepository.listOwnersByType(GOAL_SCHEDULING_OWNER_TYPE),
      removeOwner: (owner) => schedulingPort.removeOwner(owner),
      describeOwner: (owner) => `${owner.identityId}/${owner.id}`,
    }),
  ];

  const projectionRepairRuntime = createProjectionRepairRuntime(repairLanes);
  const runtimeContributions = [...incrementalRuntimes, projectionRepairRuntime];

  return {
    projectionRuntime: createCompositeRuntimeContribution(runtimeContributions),
    reconcileImportedProfile: (identityId) => projectionRepairRuntime.reconcileIdentity(identityId),
    projectionRepairMetrics: projectionRepairRuntime.metrics,
    schedulingPort,
    handlerRegistry,
  };
}
