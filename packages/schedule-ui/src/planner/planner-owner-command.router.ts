import type { ScheduleClientPort } from '@memoflow/schedule-client';
import { presentErrorMessage } from '@memoflow/transport-contracts/result';
import type { Result } from '@memoflow/transport-contracts/result';
import type { CalendarEventProjection, PlannerEventRange } from '@memoflow/schedule-contracts';
import type { RescheduleTaskInput } from '@memoflow/task-contracts';
import { asHm, type Hm, type Instant, type Ymd } from '@memoflow/time';
import type { ScheduleTimePort } from '../schedule-ui-host';

const MINUTE_MS = 60_000;

export type PlannerMutationKind = 'move' | 'resize';

export type PlannerMutationConflictReason = 'target-date-occupied' | 'stale-version' | 'generic';

export interface PlannerMutationRequest {
  readonly kind: PlannerMutationKind;
  readonly projection: CalendarEventProjection;
  readonly nextRange: PlannerEventRange;
}

export type PlannerMutationOutcome =
  | {
      readonly status: 'applied';
      readonly ownerType: CalendarEventProjection['ownerCommandTarget']['ownerType'];
    }
  | {
      readonly status: 'conflict';
      readonly code: string;
      readonly message: string;
      readonly reason: PlannerMutationConflictReason;
      readonly ownerType: CalendarEventProjection['ownerCommandTarget']['ownerType'];
    }
  | {
      readonly status: 'failed';
      readonly code: string;
      readonly message: string;
      readonly ownerType: CalendarEventProjection['ownerCommandTarget']['ownerType'];
    }
  | { readonly status: 'read-only'; readonly message: string }
  | { readonly status: 'unsupported'; readonly message: string }
  | { readonly status: 'invalid'; readonly message: string };

export interface PlannerMutationTimePort {
  readonly toYmd: (instant: Instant) => Ymd;
  readonly startOfDay: (instant: Instant) => Instant;
}

/** Build the Planner mutation time port from the provided renderer host. */
export function createPlannerMutationTimePort(host: ScheduleTimePort): PlannerMutationTimePort {
  return {
    toYmd: (instant) => host.getProductTime().calendar.toYmd(instant),
    startOfDay: (instant) => host.getProductTime().calendar.startOfDay(instant),
  };
}

export interface RoutinePlannerOwnerCommandPort {
  rescheduleOccurrence(input: {
    readonly routineId: string;
    readonly occurrenceId: string;
    readonly expectedVersion: number;
    readonly nextRange: PlannerEventRange;
  }): Promise<Result<unknown>>;
}

export interface PlannerGoalCommandPort {
  updateGoal(id: string, request: unknown): Promise<Result<unknown>>;
}

export interface PlannerTaskCommandPort {
  rescheduleOccurrence(id: string, request: RescheduleTaskInput): Promise<Result<unknown>>;
}

export interface PlannerOwnerCommandDependencies {
  readonly time: PlannerMutationTimePort;
  readonly schedule?: Pick<ScheduleClientPort, 'updateSchedule'>;
  readonly task?: PlannerTaskCommandPort;
  readonly goal?: PlannerGoalCommandPort;
  readonly routine?: RoutinePlannerOwnerCommandPort;
}

export interface PlannerOwnerCommandRouter {
  route(request: PlannerMutationRequest): Promise<PlannerMutationOutcome>;
}

function isEditable(request: PlannerMutationRequest): boolean {
  return request.kind === 'move'
    ? request.projection.editableCapabilities.move
    : request.projection.editableCapabilities.resize;
}

function conflictReason(
  result: Extract<Result<unknown>, { ok: false }>,
  code: string,
): PlannerMutationConflictReason {
  const versions = result.error.context;
  const hasVersionConflict =
    typeof versions?.currentVersion === 'number' &&
    typeof versions.expectedVersion === 'number' &&
    versions.currentVersion !== versions.expectedVersion;
  const detailCodes = new Set((result.error.details ?? []).map((detail) => detail.code));

  if (detailCodes.has('TASK_OCCURRENCE_TARGET_DATE_CONFLICT')) {
    return 'target-date-occupied';
  }

  if (
    hasVersionConflict ||
    detailCodes.has('TASK_OCCURRENCE_VERSION_CONFLICT') ||
    code === 'VERSION_CONFLICT' ||
    code === 'OPTIMISTIC_CONCURRENCY'
  ) {
    return 'stale-version';
  }

  return 'generic';
}

function resultOutcome(
  result: Result<unknown>,
  ownerType: CalendarEventProjection['ownerCommandTarget']['ownerType'],
): PlannerMutationOutcome {
  if (result.ok) return { status: 'applied', ownerType };
  const code = String(result.error.code ?? 'UNKNOWN_ERROR');
  const message = presentErrorMessage(result.error);
  if (code === 'CONFLICT' || code === 'VERSION_CONFLICT' || code === 'OPTIMISTIC_CONCURRENCY') {
    return {
      status: 'conflict',
      code,
      message,
      reason: conflictReason(result, code),
      ownerType,
    };
  }
  return { status: 'failed', code, message, ownerType };
}

function minutesFromDayStart(time: PlannerMutationTimePort, instant: Instant): number | null {
  const dayStart = time.startOfDay(instant);
  const delta = Number(instant) - Number(dayStart);
  if (delta < 0 || delta % MINUTE_MS !== 0) return null;
  const minutes = delta / MINUTE_MS;
  return Number.isInteger(minutes) && minutes >= 0 && minutes <= 1439 ? minutes : null;
}

function minuteOfDayToHm(minutes: number): Hm {
  const hour = Math.floor(minutes / 60);
  const minute = minutes % 60;
  return asHm(`${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`);
}

function taskRescheduleInput(
  projection: Extract<CalendarEventProjection, { sourceType: 'task' }>,
  nextRange: PlannerEventRange,
  time: PlannerMutationTimePort,
): RescheduleTaskInput | null {
  if (nextRange.allDay) {
    return {
      scheduleSnapshot: { date: nextRange.start, timing: { kind: 'AllDay' } },
      expectedVersion: projection.revision,
    };
  }

  const date = time.toYmd(nextRange.start);
  const startMinute = minutesFromDayStart(time, nextRange.start);
  if (startMinute == null) return null;

  if (nextRange.end == null) {
    return {
      scheduleSnapshot: {
        date,
        timing: { kind: 'At', time: minuteOfDayToHm(startMinute) },
      },
      expectedVersion: projection.revision,
    };
  }

  if (date !== time.toYmd(nextRange.end)) return null;
  const endMinute = minutesFromDayStart(time, nextRange.end);
  if (endMinute == null || endMinute <= startMinute) return null;
  return {
    scheduleSnapshot: {
      date,
      timing: {
        kind: 'Window',
        start: minuteOfDayToHm(startMinute),
        end: minuteOfDayToHm(endMinute),
      },
    },
    expectedVersion: projection.revision,
  };
}

export function createPlannerOwnerCommandRouter(
  dependencies: PlannerOwnerCommandDependencies,
): PlannerOwnerCommandRouter {
  const time = dependencies.time;

  return {
    async route(request) {
      if (!isEditable(request)) {
        return {
          status: 'read-only',
          message: `${request.kind} is not allowed for this Planner event`,
        };
      }
      const projection = request.projection;
      const owner = projection.ownerCommandTarget;

      switch (projection.sourceType) {
        case 'schedule': {
          if (!dependencies.schedule) {
            return { status: 'unsupported', message: 'Schedule owner command is unavailable' };
          }
          if (!request.nextRange.allDay && request.nextRange.end == null) {
            return { status: 'invalid', message: 'Timed CalendarEntry requires a start/end range' };
          }
          const range = request.nextRange.allDay
            ? {
                kind: 'AllDay' as const,
                start: request.nextRange.start,
                end: request.nextRange.end,
              }
            : {
                kind: 'Timed' as const,
                start: request.nextRange.start,
                end: request.nextRange.end!,
              };
          return resultOutcome(
            await dependencies.schedule.updateSchedule(owner.ownerId, {
              range,
              expectedVersion: projection.revision,
            }),
            owner.ownerType,
          );
        }

        case 'task': {
          if (!dependencies.task) {
            return { status: 'unsupported', message: 'Task owner command is unavailable' };
          }
          const input = taskRescheduleInput(projection, request.nextRange, time);
          if (!input) {
            return {
              status: 'invalid',
              message:
                'Task Planner range cannot be represented by a TaskOccurrence schedule snapshot',
            };
          }
          return resultOutcome(
            await dependencies.task.rescheduleOccurrence(owner.ownerId, input),
            owner.ownerType,
          );
        }

        case 'goal': {
          if (!dependencies.goal) {
            return { status: 'unsupported', message: 'Goal owner command is unavailable' };
          }
          if (request.kind !== 'move') {
            return { status: 'read-only', message: 'Goal dates cannot be resized' };
          }
          const nextDay = request.nextRange.allDay
            ? request.nextRange.start
            : time.toYmd(request.nextRange.start);
          const semantic = projection.displayMetadata.semantic;
          if (semantic !== 'goal-start' && semantic !== 'goal-target') {
            return {
              status: 'invalid',
              message: `Unsupported Goal Planner semantic '${semantic}'`,
            };
          }
          const requestBody =
            semantic === 'goal-start'
              ? {
                  start: { kind: 'day' as const, date: nextDay },
                  expectedVersion: projection.revision,
                }
              : {
                  target: { kind: 'day' as const, date: nextDay },
                  expectedVersion: projection.revision,
                };
          return resultOutcome(
            await dependencies.goal.updateGoal(owner.ownerId, requestBody),
            owner.ownerType,
          );
        }

        case 'routine': {
          if (!dependencies.routine) {
            return { status: 'unsupported', message: 'Routine owner command is unavailable' };
          }
          return resultOutcome(
            await dependencies.routine.rescheduleOccurrence({
              routineId: owner.ownerId,
              occurrenceId: projection.sourceId,
              expectedVersion: projection.revision,
              nextRange: request.nextRange,
            }),
            owner.ownerType,
          );
        }
      }
    },
  };
}
