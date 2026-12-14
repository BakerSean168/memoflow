/**
 * TaskOccurrenceMaintenanceRuntime — explicit occurrence materialization worker.
 *
 * Reconciles the canonical Plan schedule against independently-owned occurrence
 * facts. No generation cursor/horizon is stored on TaskPlan.
 */

import { hasFiniteRecurrence } from '../../domain/services/task-pause-window';
import { createLogger } from '@memoflow/utils/logger';
import { TASK_OCCURRENCE_GENERATION_CONFIG } from '@memoflow/task-contracts';
import type { ITaskOccurrenceRepository, ITaskPlanRepository } from '../../domain/repositories';
import type { TaskModuleRuntimeContribution } from '../task.module';
import type { TaskWriteTransactionRunner } from '../../application/use-cases/commands/task-write-support';
import { TaskOccurrenceGenerationService } from '../../domain/services';
import { createTimeFacade, type UserTimeContextPort } from '@memoflow/time';

const { TARGET_GENERATE_AHEAD_DAYS } = TASK_OCCURRENCE_GENERATION_CONFIG;
const DEFAULT_REFILL_INTERVAL_MS = 5 * 60 * 1000;
const logger = createLogger('TaskOccurrenceMaintenanceRuntime');

export interface TaskOccurrenceMaintenanceRuntimeDeps {
  readonly taskPlanRepository: ITaskPlanRepository;
  readonly taskOccurrenceRepository: ITaskOccurrenceRepository;
  /**
   * 事务化写路径：实例写入与 `task:occurrence-generated` 事件发布在同一事务里
   * 落袋，且不重写未变更的计划行（issue #1360 发现 06）。
   */
  readonly taskWriteTransactionRunner: TaskWriteTransactionRunner;
  readonly userTimeContextPort: UserTimeContextPort;
  readonly intervalMs?: number;
  readonly now?: () => number;
  readonly generationService?: TaskOccurrenceGenerationService;
}

export function createTaskOccurrenceMaintenanceRuntime(
  deps: TaskOccurrenceMaintenanceRuntimeDeps,
): TaskModuleRuntimeContribution {
  const generationService = deps.generationService ?? new TaskOccurrenceGenerationService();
  let timer: NodeJS.Timeout | null = null;
  let running = false;

  async function refillPass(): Promise<void> {
    if (running) return;
    running = true;
    try {
      const now = (deps.now ?? Date.now)();
      const plans = await deps.taskPlanRepository.findActiveRecurringPlansForMaterialization();

      // 单个计划失败不得中断整轮补齐：逐计划隔离异常并继续后续计划。
      for (const plan of plans) {
        const planId = String(plan.id);
        try {
          const identityId = String(plan.identityId);
          const timeContext = await deps.userTimeContextPort.getUserTimeContext(identityId);
          const targetDate = Number(
            createTimeFacade({ context: timeContext }).calendar.addDays(
              now,
              TARGET_GENERATE_AHEAD_DAYS,
            ),
          );
          const existingOccurrences = await deps.taskOccurrenceRepository.findByPlanId(
            planId,
            identityId,
            'facts',
          );
          const occurrences = generationService.generateOccurrences(plan, timeContext, {
            now,
            targetDate,
            existingOccurrences,
            pauses: hasFiniteRecurrence(plan.schedule)
              ? await deps.taskPlanRepository.findPauseWindows(identityId, planId)
              : [],
          });
          if (occurrences.length === 0) continue;

          // 计划本身无变更：只在事务里写实例并发布补事件，绝不重写计划行。
          await deps.taskWriteTransactionRunner.run(async (repositories) => {
            await repositories.occurrenceRepository.saveMany(occurrences);
            if (repositories.planRepository) {
              await repositories.planRepository.publishPendingEvents(plan);
            }
          });
        } catch (error) {
          logger.error('[TaskMaintenance] Plan refill failed', {
            planId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }

      if (plans.length > 0) {
        logger.info(`[TaskMaintenance] Refill pass complete (${plans.length} plans)`);
      }
    } catch (error) {
      logger.error('[TaskMaintenance] Refill pass failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      running = false;
    }
  }

  return {
    async start(): Promise<void> {
      if (timer) return;
      await refillPass();
      timer = setInterval(() => void refillPass(), deps.intervalMs ?? DEFAULT_REFILL_INTERVAL_MS);
      timer.unref?.();
    },

    async stop(): Promise<void> {
      if (!timer) return;
      clearInterval(timer);
      timer = null;
    },
  };
}
