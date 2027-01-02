import { describe, expect, it } from 'vitest';
import {
  createPublicFailure,
  defineFailureRegistry,
  EmptyFailureDetailsSchema,
  FailureCategories,
  fail,
  ResultErrorException,
  toHttpResponse,
  toIpcResult,
} from '@memoflow/transport-contracts/result';
import { DuplicateChecklistItemIdError } from '../../../../domain/value-objects/task-errors';
import { OptimisticConcurrencyError } from '../../../../domain/errors/optimistic-concurrency.error';
import { mapTaskWriteErrorToResultError } from '../task-write-support';

describe('Task write failure semantics', () => {
  it.each(['CONFLICT', 'SERVICE_UNAVAILABLE', 'duplicate_checklist_item_id'])(
    'preserves %s and public fields through HTTP and IPC',
    (code) => {
      const details = [{ field: 'name', code: 'invalid', message: 'Invalid name' }];
      const context = { planId: 'plan-1' };
      const cause = new Error('private database diagnostics');
      const input = new ResultErrorException('Public message', code, details, context, 409, cause);
      const mapped = mapTaskWriteErrorToResultError(input, 'Fallback');
      expect(mapped).toMatchObject({ code, message: 'Public message', details, context, cause });
      const http = toHttpResponse(fail(mapped));
      const ipc = toIpcResult(fail(mapped));
      expect(http.code).toBe(
        code === 'CONFLICT' ? 409 : code === 'SERVICE_UNAVAILABLE' ? 503 : 422,
      );
      for (const response of [http, ipc]) {
        expect(response.error).toMatchObject({ code, message: 'Public message', details, context });
        expect(JSON.stringify(response)).not.toContain('private database');
        expect(response.error).not.toHaveProperty('cause');
        expect(response.error).not.toHaveProperty('stack');
      }
    },
  );

  it('preserves typed failure semantics on structured exceptions and plain errors', () => {
    const registry = defineFailureRegistry({
      TASK_WRITE_UNAVAILABLE: {
        category: FailureCategories.Unavailable,
        details: EmptyFailureDetailsSchema,
        retryHint: { kind: 'transient' },
        telemetry: 'task_write_unavailable',
      },
    });
    const failure = createPublicFailure(registry, 'TASK_WRITE_UNAVAILABLE', {});
    const cause = new Error('private provider details');
    for (const input of [
      new ResultErrorException(
        'Unavailable',
        failure.code,
        undefined,
        undefined,
        503,
        cause,
        failure,
      ),
      { code: failure.code, message: 'Unavailable', failure, cause },
    ]) {
      const mapped = mapTaskWriteErrorToResultError(input, 'Fallback');
      expect(mapped.failure).toEqual(failure);
      const http = toHttpResponse(fail(mapped));
      const ipc = toIpcResult(fail(mapped));
      expect(http.code).toBe(503);
      expect(http.error?.failure).toEqual(failure);
      expect(ipc.error?.failure).toEqual(failure);
      expect(JSON.stringify([http, ipc])).not.toContain('private provider');
    }
  });

  it('preserves concrete domain codes and maps optimistic concurrency explicitly', () => {
    expect(
      mapTaskWriteErrorToResultError(new DuplicateChecklistItemIdError('item-1'), 'Fallback'),
    ).toMatchObject({ code: 'duplicate_checklist_item_id' });
    expect(
      mapTaskWriteErrorToResultError(
        new OptimisticConcurrencyError('TaskPlan', 'plan-1', 1, 2),
        'Fallback',
      ),
    ).toMatchObject({
      code: 'CONFLICT',
      context: { aggregateName: 'TaskPlan', aggregateId: 'plan-1' },
    });
  });

  it.each([
    ['task_plan_not_found', 404, 'not_found'],
    ['invalid_task_plan_state', 409, 'conflict'],
    ['task_plan_archived', 409, 'conflict'],
    ['duplicate_checklist_item_id', 422, 'validation'],
    ['invalid_goal_binding', 422, 'validation'],
    ['invalid_date_range', 422, 'validation'],
    ['occurrence_generation_failed', 500, 'internal'],
    ['task_occurrence_not_found', 404, 'not_found'],
    ['task_occurrence_already_completed', 409, 'conflict'],
  ])('projects the Task fault %s through the shared failure category', (code, status, category) => {
    const mapped = mapTaskWriteErrorToResultError(
      new ResultErrorException('Public message', String(code)),
      'Fallback',
    );
    const http = toHttpResponse(fail(mapped));
    const ipc = toIpcResult(fail(mapped));
    expect(http.code).toBe(status);
    expect(http.error?.failure).toMatchObject({ code: String(code).toUpperCase(), category });
    expect(ipc.error?.failure).toEqual(http.error?.failure);
  });

  it('uses a stable public fallback for unknown exceptions while retaining internal diagnostics', () => {
    const cause = new Error('private SQL and credentials');
    const mapped = mapTaskWriteErrorToResultError(cause, 'Failed to save task');
    expect(mapped).toMatchObject({ code: 'INTERNAL_ERROR', message: 'Failed to save task', cause });
    for (const response of [toHttpResponse(fail(mapped)), toIpcResult(fail(mapped))]) {
      expect(response.error).toMatchObject({
        code: 'INTERNAL_ERROR',
        message: 'Failed to save task',
      });
      expect(JSON.stringify(response)).not.toContain('private SQL');
    }
  });
});
