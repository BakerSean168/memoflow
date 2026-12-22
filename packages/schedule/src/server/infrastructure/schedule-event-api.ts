import { toResultErrorException } from '@memoflow/transport-contracts/result';
import type { IScheduleRepository } from '../domain/repositories/i-schedule-repository';
import type { ScheduleEventApplicationPort } from '../application/schedule.application.port';
import { ScheduleEventApplicationService } from '../application/services/schedule-event-application-service';
import { ScheduleConflictDetectionService } from '../application/services/schedule-conflict-detection-service';
import { ScheduleConflictResolutionService } from '../application/services/schedule-conflict-resolution-service';
import type { CreateScheduleRequest, UpdateScheduleRequest } from '@memoflow/schedule-contracts';
import { resultify } from '@memoflow/utils/result';

export interface ScheduleModuleUseCases {
  readonly scheduleEventService: ScheduleEventApplicationService;
  readonly conflictDetectionService: ScheduleConflictDetectionService;
  readonly conflictResolutionService: ScheduleConflictResolutionService;
}

function toCreateSchedulePayload(data: CreateScheduleRequest, identityId: string) {
  return {
    identityId,
    title: data.name,
    range: data.range,
    description: data.description,
    location: data.location,
    attendees: data.attendees,
  };
}

function toUpdateSchedulePayload(data: UpdateScheduleRequest) {
  return {
    title: data.name,
    range: data.range,
    description: data.description,
    location: data.location,
    attendees: data.attendees,
    expectedVersion: data.expectedVersion,
  };
}

export function createScheduleUseCases(dependencies: {
  readonly scheduleRepository: IScheduleRepository;
}): ScheduleModuleUseCases {
  const scheduleEventService = new ScheduleEventApplicationService(dependencies.scheduleRepository);
  const conflictDetectionService = new ScheduleConflictDetectionService(
    dependencies.scheduleRepository,
  );
  return {
    scheduleEventService,
    conflictDetectionService,
    conflictResolutionService: new ScheduleConflictResolutionService(
      scheduleEventService,
      conflictDetectionService,
    ),
  };
}

export function createScheduleEventApi(
  useCases: ScheduleModuleUseCases,
): ScheduleEventApplicationPort {
  return {
    createEvent: async (data, ctx) =>
      resultify(
        () =>
          useCases.scheduleEventService.createSchedule(
            toCreateSchedulePayload(data, ctx.identityId),
          ),
        'Failed to create schedule event',
      ),
    getEvent: async (id, ctx) =>
      resultify(async () => {
        const event = await useCases.scheduleEventService.getSchedule(id, ctx.identityId);
        if (!event) {
          throw toResultErrorException({ code: 'NOT_FOUND', message: '日程不存在' }, 404);
        }
        return event;
      }, 'Failed to get schedule event'),
    listAllEvents: async (ctx) =>
      resultify(
        () => useCases.scheduleEventService.getSchedulesByAccount(ctx.identityId),
        'Failed to list schedule events',
      ),
    listEvents: async (query, _ctx) =>
      resultify(
        () =>
          useCases.scheduleEventService.getSchedulesByRange(
            query.identityId,
            query.startTime,
            query.endTime,
          ),
        'Failed to list schedule events',
      ),
    updateEvent: async (id, data, ctx) =>
      resultify(
        () =>
          useCases.scheduleEventService.updateSchedule(
            id,
            ctx.identityId,
            toUpdateSchedulePayload(data),
          ),
        'Failed to update schedule event',
      ),
    deleteEvent: async (id, ctx, expectedVersion) =>
      resultify(async () => {
        await useCases.scheduleEventService.deleteSchedule(id, ctx.identityId, expectedVersion);
        return null;
      }, 'Failed to delete schedule event'),
    getConflicts: async (id, ctx) =>
      resultify(
        () => useCases.conflictResolutionService.getConflicts(id, ctx.identityId),
        'Failed to get schedule conflicts',
      ),
    detectConflicts: async (data) =>
      resultify(
        () => useCases.conflictResolutionService.detectConflicts(data),
        'Failed to detect schedule conflicts',
      ),
    createEventWithConflictDetection: async (data, ctx) =>
      resultify(
        () => useCases.conflictResolutionService.createWithConflictDetection(data, ctx.identityId),
        'Failed to create schedule event with conflict detection',
      ),
    resolveConflict: async (id, data, ctx) =>
      resultify(
        () => useCases.conflictResolutionService.resolveConflict(id, data, ctx.identityId),
        'Failed to resolve schedule conflict',
      ),
  };
}
