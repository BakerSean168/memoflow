import type { Result } from '@memoflow/transport-contracts/result';
import type { ExecutionContext } from '@memoflow/transport-contracts';
import type { OperationTimelineEntry, OperationAuditRecord } from '@memoflow/operations-contracts';
import type {
  CreateScheduleRequest,
  DetectConflictsInternalQuery,
  GetSchedulesByTimeRangeInternalQuery,
  ResolveConflictRequest,
  UpdateScheduleRequest,
} from '@memoflow/schedule-contracts';

/**
 * Planner/Calendar operational surface.
 *
 * Worker-job diagnostics live in @memoflow/scheduler. This port owns only
 * Calendar reliability/operations that are backed by Schedule-owned state.
 */
export interface ScheduleApplicationPort {
  queryRebuildTimeline(ctx: ExecutionContext): Promise<Result<OperationTimelineEntry[]>>;
  replayRebuildOutbox(operationId: string, ctx: ExecutionContext): Promise<Result<unknown>>;
  getOperationAudit(ctx: ExecutionContext): Promise<Result<OperationAuditRecord[]>>;
}

/** Transport-neutral callable application surface for Calendar entries. */
export interface ScheduleEventApplicationPort {
  createEvent(data: CreateScheduleRequest, ctx: ExecutionContext): Promise<Result<unknown>>;
  getEvent(id: string, ctx: ExecutionContext): Promise<Result<unknown>>;
  listAllEvents(ctx: ExecutionContext): Promise<Result<unknown>>;
  listEvents(
    query: GetSchedulesByTimeRangeInternalQuery,
    ctx: ExecutionContext,
  ): Promise<Result<unknown>>;
  updateEvent(
    id: string,
    data: UpdateScheduleRequest,
    ctx: ExecutionContext,
  ): Promise<Result<unknown>>;
  deleteEvent(id: string, ctx: ExecutionContext, expectedVersion: number): Promise<Result<unknown>>;
  getConflicts(id: string, ctx: ExecutionContext): Promise<Result<unknown>>;
  detectConflicts(data: DetectConflictsInternalQuery): Promise<Result<unknown>>;
  createEventWithConflictDetection(
    data: CreateScheduleRequest,
    ctx: ExecutionContext,
  ): Promise<Result<unknown>>;
  resolveConflict(
    id: string,
    data: ResolveConflictRequest,
    ctx: ExecutionContext,
  ): Promise<Result<unknown>>;
}
