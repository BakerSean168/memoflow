import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TaskPlanStatus } from '@memoflow/task-contracts';
import { createTimeContext, createTimeFacade } from '@memoflow/time';
import { createTaskOccurrenceMaintenanceRuntime } from '../task-occurrence-maintenance-runtime';
import { createInlineTaskWriteTransactionRunner } from '../../../application/use-cases/commands/task-write-support';

const TEST_CONTEXT = createTimeContext({ timeZone: 'America/New_York', weekStartsOn: 0 });
const TEST_TIME = createTimeFacade({ context: TEST_CONTEXT });
const TEST_USER_TIME_CONTEXT_PORT = {
  getUserTimeContext: vi.fn().mockResolvedValue(TEST_CONTEXT),
};

function createDeps() {
  const plans = [
    {
      id: 'tpl-1',
      identityId: 'identity-1',
      status: TaskPlanStatus.Active,
      schedule: { recurrence: { end: { kind: 'Never' } } },
    },
  ];
  const existingOccurrences = [{ id: 'existing-1', scheduleDate: '2026-03-09' }];
  const planRepository = {
    findActiveRecurringPlansForMaterialization: vi.fn().mockResolvedValue(plans),
    save: vi.fn().mockResolvedValue(undefined),
    publishPendingEvents: vi.fn().mockResolvedValue(undefined),
  };
  const occurrenceRepository = {
    findByPlanId: vi.fn().mockResolvedValue(existingOccurrences),
    saveMany: vi.fn().mockResolvedValue(undefined),
  };
  return { plans, existingOccurrences, planRepository, occurrenceRepository };
}

function createRunner(planRepository: object, occurrenceRepository: object) {
  return createInlineTaskWriteTransactionRunner({
    planRepository: planRepository as never,
    occurrenceRepository: occurrenceRepository as never,
  });
}

describe('TaskOccurrenceMaintenanceRuntime (R2-3)', () => {
  afterEach(() => vi.useRealTimers());
  beforeEach(() => {
    vi.useFakeTimers();
    TEST_USER_TIME_CONTEXT_PORT.getUserTimeContext.mockClear();
  });

  it('reconciles active recurring plans against existing occurrence facts on start', async () => {
    const { plans, existingOccurrences, planRepository, occurrenceRepository } = createDeps();
    const generateOccurrences = vi.fn().mockReturnValue([{ id: 'i-1' }]);
    const runtime = createTaskOccurrenceMaintenanceRuntime({
      taskPlanRepository: planRepository as never,
      taskOccurrenceRepository: occurrenceRepository as never,
      taskWriteTransactionRunner: createRunner(planRepository, occurrenceRepository),
      userTimeContextPort: TEST_USER_TIME_CONTEXT_PORT,
      generationService: { generateOccurrences } as never,
      now: () => Date.parse('2026-03-08T04:30:00.000Z'),
    });

    await runtime.start();

    expect(planRepository.findActiveRecurringPlansForMaterialization).toHaveBeenCalledTimes(1);
    expect(occurrenceRepository.findByPlanId).toHaveBeenCalledWith('tpl-1', 'identity-1', 'facts');
    expect(TEST_USER_TIME_CONTEXT_PORT.getUserTimeContext).toHaveBeenCalledWith('identity-1');
    const expectedNow = Date.parse('2026-03-08T04:30:00.000Z');
    const expectedTarget = Number(TEST_TIME.calendar.addDays(expectedNow, 100));
    expect(generateOccurrences).toHaveBeenCalledWith(plans[0], TEST_CONTEXT, {
      now: expectedNow,
      targetDate: expectedTarget,
      existingOccurrences,
      pauses: [],
    });
    expect(occurrenceRepository.saveMany).toHaveBeenCalledWith([{ id: 'i-1' }]);
    // 计划本身无变更：只发布补事件，绝不重写计划行（issue #1360 发现 06）。
    expect(planRepository.publishPendingEvents).toHaveBeenCalledTimes(1);
    expect(planRepository.save).not.toHaveBeenCalled();

    await runtime.stop();
  });

  it('does not persist Plan or occurrences when reconciliation finds no hole', async () => {
    const { planRepository, occurrenceRepository } = createDeps();
    const generateOccurrences = vi.fn().mockReturnValue([]);
    const runtime = createTaskOccurrenceMaintenanceRuntime({
      taskPlanRepository: planRepository as never,
      taskOccurrenceRepository: occurrenceRepository as never,
      taskWriteTransactionRunner: createRunner(planRepository, occurrenceRepository),
      userTimeContextPort: TEST_USER_TIME_CONTEXT_PORT,
      generationService: { generateOccurrences } as never,
      now: () => Date.parse('2026-03-08T04:30:00.000Z'),
    });

    await runtime.start();

    expect(generateOccurrences).toHaveBeenCalledTimes(1);
    expect(occurrenceRepository.saveMany).not.toHaveBeenCalled();
    expect(planRepository.publishPendingEvents).not.toHaveBeenCalled();
    expect(planRepository.save).not.toHaveBeenCalled();

    await runtime.stop();
  });
  it.each(['startup', 'interval'] as const)(
    'drains a blocked %s pass and does not reinstall timers',
    async (phase) => {
      const { planRepository, occurrenceRepository } = createDeps();
      let finish!: (rows: never[]) => void;
      planRepository.findActiveRecurringPlansForMaterialization.mockResolvedValue([]);
      const block = () =>
        new Promise<never[]>((resolve) => {
          finish = resolve;
        });
      if (phase === 'startup')
        planRepository.findActiveRecurringPlansForMaterialization.mockImplementationOnce(block);
      else
        planRepository.findActiveRecurringPlansForMaterialization
          .mockImplementationOnce(async () => [])
          .mockImplementationOnce(block);
      const runtime = createTaskOccurrenceMaintenanceRuntime({
        taskPlanRepository: planRepository as never,
        taskOccurrenceRepository: occurrenceRepository as never,
        taskWriteTransactionRunner: createRunner(planRepository, occurrenceRepository),
        userTimeContextPort: TEST_USER_TIME_CONTEXT_PORT,
        intervalMs: 10,
      });
      const starting = runtime.start();
      if (phase === 'interval') {
        await starting;
        vi.advanceTimersByTime(10);
      }
      let stopped = false;
      const stopping = runtime.stop().then(() => {
        stopped = true;
      });
      const repeatedStop = runtime.stop();
      await Promise.resolve();
      await Promise.resolve();
      expect(stopped).toBe(false);
      finish([]);
      await Promise.all([starting, stopping, repeatedStop]);
      const reads = planRepository.findActiveRecurringPlansForMaterialization.mock.calls.length;
      await vi.advanceTimersByTimeAsync(100);
      expect(planRepository.findActiveRecurringPlansForMaterialization).toHaveBeenCalledTimes(
        reads,
      );
      await Promise.all([runtime.start(), runtime.start()]);
      expect(planRepository.findActiveRecurringPlansForMaterialization).toHaveBeenCalledTimes(
        reads + 1,
      );
      await runtime.stop();
      expect(vi.getTimerCount()).toBe(0);
    },
  );
});
