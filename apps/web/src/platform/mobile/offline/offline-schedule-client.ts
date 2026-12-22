import type { IScheduleEventApiClient } from '@memoflow/schedule-client';
import type { ScheduleEventController } from '@memoflow/schedule/mobile';
import type { ExecutionContext } from '@memoflow/transport-contracts';
import { error, ok, type Result } from '@memoflow/transport-contracts/result';
import { offlineContext } from './offline-context';

type OkData<T> = T extends Promise<Result<infer D>> ? D : never;
type CalendarEntry = OkData<ReturnType<IScheduleEventApiClient['getSchedule']>>;
type CalendarEntryList = OkData<ReturnType<IScheduleEventApiClient['getSchedulesByTimeRange']>>;
type ConflictDetection = OkData<ReturnType<IScheduleEventApiClient['getScheduleConflicts']>>;
type CreateWithConflict = OkData<
  ReturnType<IScheduleEventApiClient['createScheduleWithConflictDetection']>
>;
type ResolvedConflict = OkData<ReturnType<IScheduleEventApiClient['resolveConflict']>>;
type CalendarEntryRange = CalendarEntry['range'];
type AppliedResolution = ResolvedConflict['applied'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function requireString(value: unknown, name: string): string {
  if (typeof value !== 'string') throw new TypeError(`Invalid offline Schedule ${name}`);
  return value;
}

function requireNumber(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`Invalid offline Schedule ${name}`);
  }
  return value;
}

function optionalString(value: unknown, name: string): void {
  if (value !== undefined && typeof value !== 'string') {
    throw new TypeError(`Invalid offline Schedule ${name}`);
  }
}

function parseRange(value: unknown): CalendarEntryRange {
  if (!isRecord(value)) throw new TypeError('Invalid offline Schedule range');
  if (value.kind === 'Timed') {
    requireNumber(value.start, 'range.start');
    requireNumber(value.end, 'range.end');
    return value as CalendarEntryRange;
  }
  if (value.kind === 'AllDay') {
    requireString(value.start, 'range.start');
    if (value.end !== null && typeof value.end !== 'string') {
      throw new TypeError('Invalid offline Schedule range.end');
    }
    return value as CalendarEntryRange;
  }
  throw new TypeError('Invalid offline Schedule range kind');
}

function parseCalendarEntry(value: unknown): CalendarEntry {
  if (!isRecord(value)) throw new TypeError('Invalid offline Schedule entry');
  requireString(value.id, 'id');
  requireString(value.identityId, 'identityId');
  requireString(value.title, 'title');
  optionalString(value.description, 'description');
  optionalString(value.location, 'location');
  if (value.attendees !== undefined) {
    if (
      !Array.isArray(value.attendees) ||
      value.attendees.some((item) => typeof item !== 'string')
    ) {
      throw new TypeError('Invalid offline Schedule attendees');
    }
  }
  parseRange(value.range);
  requireNumber(value.version, 'version');
  requireNumber(value.createdAt, 'createdAt');
  requireNumber(value.updatedAt, 'updatedAt');
  return value as CalendarEntry;
}

function parseCalendarEntryList(value: unknown): CalendarEntryList {
  if (!Array.isArray(value)) throw new TypeError('Invalid offline Schedule entry list');
  return value.map(parseCalendarEntry);
}

function parseConflictDetection(value: unknown): ConflictDetection {
  if (!isRecord(value)) throw new TypeError('Invalid offline Schedule conflict result');
  if (typeof value.hasConflict !== 'boolean') {
    throw new TypeError('Invalid offline Schedule conflict flag');
  }
  if (!Array.isArray(value.conflicts)) {
    throw new TypeError('Invalid offline Schedule conflicts');
  }
  for (const conflict of value.conflicts) {
    if (!isRecord(conflict)) throw new TypeError('Invalid offline Schedule conflict');
    requireString(conflict.scheduleId, 'conflict.scheduleId');
    requireString(conflict.scheduleTitle, 'conflict.scheduleTitle');
    requireNumber(conflict.overlapStart, 'conflict.overlapStart');
    requireNumber(conflict.overlapEnd, 'conflict.overlapEnd');
    requireNumber(conflict.overlapDuration, 'conflict.overlapDuration');
    optionalString(conflict.severity, 'conflict.severity');
  }
  if (!Array.isArray(value.suggestions)) {
    throw new TypeError('Invalid offline Schedule conflict suggestions');
  }
  for (const suggestion of value.suggestions) {
    if (!isRecord(suggestion)) throw new TypeError('Invalid offline Schedule suggestion');
    requireString(suggestion.type, 'suggestion.type');
    requireNumber(suggestion.newStartTime, 'suggestion.newStartTime');
    requireNumber(suggestion.newEndTime, 'suggestion.newEndTime');
    optionalString(suggestion.description, 'suggestion.description');
  }
  return value as ConflictDetection;
}

function parseCreateWithConflict(value: unknown): CreateWithConflict {
  if (!isRecord(value)) throw new TypeError('Invalid offline Schedule create result');
  const schedule = parseCalendarEntry(value.schedule);
  if (value.conflicts === undefined) return { schedule };
  return { schedule, conflicts: parseConflictDetection(value.conflicts) };
}

function parseAppliedResolution(value: unknown): AppliedResolution {
  if (!isRecord(value)) throw new TypeError('Invalid offline Schedule applied resolution');
  requireString(value.strategy, 'applied.strategy');
  if (value.previousStartTime !== undefined) {
    requireNumber(value.previousStartTime, 'applied.previousStartTime');
  }
  if (value.previousEndTime !== undefined) {
    requireNumber(value.previousEndTime, 'applied.previousEndTime');
  }
  if (!Array.isArray(value.changes) || value.changes.some((item) => typeof item !== 'string')) {
    throw new TypeError('Invalid offline Schedule resolution changes');
  }
  return value as AppliedResolution;
}

function parseResolvedConflict(value: unknown): ResolvedConflict {
  if (!isRecord(value)) throw new TypeError('Invalid offline Schedule resolve result');
  return {
    schedule: parseCalendarEntry(value.schedule),
    conflicts: parseConflictDetection(value.conflicts),
    applied: parseAppliedResolution(value.applied),
  };
}

function parseCreatedEntry(value: unknown): CalendarEntry {
  if (isRecord(value) && 'schedule' in value) return parseCalendarEntry(value.schedule);
  return parseCalendarEntry(value);
}

function parseResult<T>(value: unknown, parse: (value: unknown) => T): Result<T> {
  try {
    return ok(parse(value));
  } catch (cause) {
    return error(
      'INTERNAL_ERROR',
      cause instanceof Error ? cause.message : 'Invalid offline Schedule response',
    );
  }
}

export function createOfflineScheduleApiClient(
  controller: ScheduleEventController,
  getIdentityId: () => string,
  requestSync: () => void,
): IScheduleEventApiClient {
  async function withIdentity<T>(
    parse: (value: unknown) => T,
    call: (cx: ExecutionContext) => Promise<Result<unknown>>,
  ): Promise<Result<T>> {
    const identity = getIdentityId();
    if (!identity) return error('UNAUTHORIZED', 'No matching identity for offline Schedule access');
    const result = await call(offlineContext(identity));
    if (!result.ok) return result;
    return parseResult(result.data, parse);
  }

  async function write<T>(
    parse: (value: unknown) => T,
    call: (cx: ExecutionContext) => Promise<Result<unknown>>,
  ): Promise<Result<T>> {
    const result = await withIdentity(parse, call);
    if (result.ok) requestSync();
    return result;
  }

  return {
    createSchedule: (data) => write(parseCreatedEntry, (cx) => controller.create(data, cx)),
    getSchedule: (id) => withIdentity(parseCalendarEntry, (cx) => controller.get(id, cx)),
    getSchedulesByAccount: () =>
      withIdentity(parseCalendarEntryList, (cx) => controller.getAll(cx)),
    getSchedulesByTimeRange: (params) =>
      withIdentity(parseCalendarEntryList, (cx) =>
        controller.getByTimeRange({ startTime: params.startTime, endTime: params.endTime }, cx),
      ),
    updateSchedule: (id, data) =>
      write(parseCalendarEntry, (cx) => controller.update(id, data, cx)),
    deleteSchedule: (id, expectedVersion) =>
      write(
        () => undefined,
        (cx) => controller.delete(id, { expectedVersion }, cx),
      ),
    getScheduleConflicts: (id) =>
      withIdentity(parseConflictDetection, (cx) => controller.getConflicts(id, cx)),
    detectConflicts: (params) =>
      withIdentity(parseConflictDetection, (cx) =>
        controller.detectConflicts(
          {
            startTime: params.startTime,
            endTime: params.endTime,
            ...(params.excludeId === undefined ? {} : { excludeId: params.excludeId }),
          },
          cx,
        ),
      ),
    createScheduleWithConflictDetection: (request) =>
      write(parseCreateWithConflict, (cx) => controller.createWithConflictDetection(request, cx)),
    resolveConflict: (scheduleId, request) =>
      write(parseResolvedConflict, (cx) => controller.resolveConflict(scheduleId, request, cx)),
  };
}
