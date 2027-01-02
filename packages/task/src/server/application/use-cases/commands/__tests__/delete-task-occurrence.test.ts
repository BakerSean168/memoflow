import type { ITaskPlanRepository } from '../../../../domain/repositories/i-task-plan-repository';
import { describe, it, expect, vi } from 'vitest';
import '@memoflow/test-utils/helpers/result-matchers';
import { createMockRepo } from '@memoflow/test-utils/mocks';
import type { ITaskOccurrenceRepository } from '../../../../domain/repositories/i-task-occurrence-repository';
import { aTaskOccurrence } from '../../../../../testing/task.fixture';

import { TASK_TEST_USER_TIME_CONTEXT_PORT } from '../../../../../testing/task.fixture';
import { createInlineTaskWriteTransactionRunner } from '../task-write-support';
import { DeleteTaskOccurrenceUseCase } from '../delete-task-occurrence.use-case';

describe('DeleteTaskOccurrenceUseCase', () => {
  function setup() {
    const instanceRepo = createMockRepo<ITaskOccurrenceRepository>({
      findByIdForIdentity: vi.fn().mockResolvedValue(null),
      save: vi.fn().mockResolvedValue(undefined),
    });
    const onTaskDeleted = vi.fn().mockResolvedValue(undefined);
    const useCase = new DeleteTaskOccurrenceUseCase(
      createInlineTaskWriteTransactionRunner({
        planRepository: createMockRepo<ITaskPlanRepository>({
          findByIdForIdentity: vi.fn().mockResolvedValue(null),
        }),
        occurrenceRepository: instanceRepo,
      }),
      TASK_TEST_USER_TIME_CONTEXT_PORT,
      onTaskDeleted,
    );
    return { useCase, instanceRepo, onTaskDeleted };
  }

  it('should be idempotent when occurrence is missing or unowned', async () => {
    const { useCase, instanceRepo, onTaskDeleted } = setup();

    const result = await useCase.execute('non-existent-id', 'identity-1');

    expect(result).toBeOk();
    expect(instanceRepo.findByIdForIdentity).toHaveBeenCalledWith('identity-1', 'non-existent-id');
    expect(instanceRepo.save).not.toHaveBeenCalled();

    expect(onTaskDeleted).not.toHaveBeenCalled();
  });

  it('withdraws the task reminders after an occurrence delete', async () => {
    const { useCase, instanceRepo, onTaskDeleted } = setup();
    const occurrence = await aTaskOccurrence();
    vi.mocked(instanceRepo.findByIdForIdentity).mockResolvedValue(occurrence);

    const result = await useCase.execute(occurrence.id, occurrence.identityId);

    expect(result).toBeOk();
    expect(onTaskDeleted).toHaveBeenCalledOnce();
    expect(onTaskDeleted).toHaveBeenCalledWith({ identityId: occurrence.identityId });
  });

  it('should delete the owned occurrence and return ok', async () => {
    const { useCase, instanceRepo } = setup();
    const occurrence = await aTaskOccurrence();
    vi.mocked(instanceRepo.findByIdForIdentity).mockResolvedValue(occurrence);

    const result = await useCase.execute(occurrence.id, occurrence.identityId);

    expect(result).toBeOk();
    expect(instanceRepo.save).toHaveBeenCalledWith(occurrence);
    expect(occurrence.deletedAt).toEqual(expect.any(Number));
    expect(instanceRepo.save).toHaveBeenCalledTimes(1);
  });

  it('should publish task:occurrence-deleted when the occurrence exists', async () => {
    const { useCase, instanceRepo } = setup();
    const occurrence = await aTaskOccurrence();
    vi.mocked(instanceRepo.findByIdForIdentity).mockResolvedValue(occurrence);

    await useCase.execute(occurrence.id, occurrence.identityId);

    expect(occurrence.pullDomainEvents()).toContainEqual(
      expect.objectContaining({
        eventType: 'task:occurrence-deleted',
        payload: {
          identityId: occurrence.identityId,
          taskOccurrenceId: occurrence.id,
          taskPlanId: occurrence.planId,
          deletedAt: occurrence.deletedAt,
          occurrenceVersion: occurrence.version,
        },
      }),
    );
  });
});
