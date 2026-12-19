import { isCancelledError } from '@tanstack/vue-query';
import type {
  CalendarEntryClientDTO,
  CreateScheduleRequest,
  UpdateScheduleRequest,
} from '@memoflow/schedule-contracts';
import type { Result } from '@memoflow/transport-contracts/result';
import { fail } from '@memoflow/transport-contracts/result';
import type { ScheduleContext } from './useScheduleContext';
import { useScheduleUiHost, type ScheduleTimePort } from '../schedule-ui-host';

function overlapsPlannerWindow(
  entry: CalendarEntryClientDTO,
  startTime: number,
  endTime: number,
  host: ScheduleTimePort,
): boolean {
  if (entry.range.kind === 'Timed') {
    return entry.range.start < endTime && entry.range.end > startTime;
  }

  const time = host.getProductTime();
  const startDate = String(time.calendar.toYmd(startTime));
  const endDate = String(time.calendar.toYmd(Math.max(startTime, endTime - 1)));
  const entryEnd = entry.range.end ?? entry.range.start;
  return entry.range.start <= endDate && entryEnd >= startDate;
}

export function useScheduleCalendar(ctx: ScheduleContext) {
  const scheduleHost = useScheduleUiHost();
  const { store, service, handleError } = ctx;
  const runtime = scheduleHost.useServerStateRuntime();
  const resolveIdentityScope = scheduleHost.useServerStateIdentityScope();

  function patchCachedEntries(
    update: (current: CalendarEntryClientDTO[]) => CalendarEntryClientDTO[],
  ): void {
    runtime.queryClient.setQueryData<CalendarEntryClientDTO[]>(
      scheduleHost.scheduleCalendarQueryKeys.entries(resolveIdentityScope()),
      (current) => update(current ?? []),
    );
  }

  async function fetchCalendarEntries(
    startTime: number,
    endTime: number,
    options: { force?: boolean } = {},
  ): Promise<CalendarEntryClientDTO[]> {
    const identityScope = resolveIdentityScope();
    const queryKey = scheduleHost.scheduleCalendarQueryKeys.entries(identityScope);
    const cachedEntries = runtime.queryClient.getQueryData<CalendarEntryClientDTO[]>(queryKey);
    if (cachedEntries) {
      // The shared store mirrors the full owner facts, not the requested window:
      // a narrow fetch (e.g. the shell capsule's today-only read) must never drop
      // the facts a wide view (e.g. the Planner week) already loaded. Each
      // useCalendarView instance filters the shared store to its own window.
      store.setCalendarEntries(cachedEntries);
    }
    store.setLoading(cachedEntries === undefined);
    store.setError(null);
    try {
      // P4-2301A: cache the owner facts before applying the current Planner-window projection.
      // The cache survives shell Popover unmounts and prevents hover-driven duplicate I/O.
      // The store keeps the full owner list; the window projection is applied only to
      // this call's return value, and each useCalendarView instance filters the
      // shared store to its own window when deriving projections.
      const allEntries = await runtime.queryClient.fetchQuery<CalendarEntryClientDTO[]>({
        queryKey,
        staleTime: options.force ? 0 : scheduleHost.SCHEDULE_CALENDAR_STALE_TIME_MS,
        queryFn: async () => {
          const result = await service.getSchedulesByAccount();
          if (!result.ok) throw result.error;
          return result.data;
        },
      });
      // A response for the previous identity must not repaint the next identity's store.
      if (identityScope !== resolveIdentityScope()) return [];
      const entries = allEntries.filter((entry) =>
        overlapsPlannerWindow(entry, startTime, endTime, scheduleHost),
      );
      store.setCalendarEntries(allEntries);
      return entries;
    } catch (error) {
      if (!isCancelledError(error) && identityScope === resolveIdentityScope())
        handleError(error, 'schedule.error.loadCalendarEntriesFailed');
      return identityScope === resolveIdentityScope() ? (cachedEntries ?? []) : [];
    } finally {
      if (identityScope === resolveIdentityScope()) store.setLoading(false);
    }
  }

  async function createCalendarEntry(data: CreateScheduleRequest) {
    store.setError(null);
    try {
      const request = scheduleHost.sanitizeForIpc(data) as unknown as CreateScheduleRequest;
      const result = data.autoDetectConflicts
        ? await service.createScheduleWithConflictDetection(request)
        : await service.createSchedule(request);

      if (result.ok) {
        const createdEntry = 'schedule' in result.data ? result.data.schedule : result.data;
        store.setCalendarEntries([...store.calendarEntries, createdEntry]);
        patchCachedEntries((current) => [...current, createdEntry]);
        return createdEntry;
      }
      handleError(result.error, 'schedule.error.createCalendarEntryFailed');
      return null;
    } catch (e: unknown) {
      handleError(e, 'schedule.error.createCalendarEntryFailed');
      return null;
    }
  }

  async function updateCalendarEntry(
    id: string,
    data: UpdateScheduleRequest,
  ): Promise<Result<CalendarEntryClientDTO>> {
    store.setError(null);
    try {
      const result = await service.updateSchedule(
        id,
        scheduleHost.sanitizeForIpc(data) as unknown as UpdateScheduleRequest,
      );
      if (result.ok) {
        const nextEntries = store.calendarEntries.map((entry) =>
          String(entry.id) === id ? result.data : entry,
        );
        store.setCalendarEntries(nextEntries);
        patchCachedEntries((current) =>
          current.map((entry) => (String(entry.id) === id ? result.data : entry)),
        );
      } else {
        handleError(result.error, 'schedule.error.updateCalendarEntryFailed');
      }
      return result;
    } catch (error: unknown) {
      handleError(error, 'schedule.error.updateCalendarEntryFailed');
      return fail({
        code: 'INTERNAL_ERROR',
        message: 'Failed to update schedule entry',
        cause: error,
      });
    }
  }

  async function deleteCalendarEntry(id: string, expectedVersion?: number) {
    store.setError(null);
    try {
      const entry = store.calendarEntries.find((e) => e.id === id);
      const version = expectedVersion ?? entry?.version;
      if (version === undefined || version === null) {
        throw new Error('Cannot delete schedule entry without a known current version');
      }
      const result = await service.deleteSchedule(id, version);
      if (result.ok) {
        const nextEntries = store.calendarEntries.filter((e) => e.id !== id);
        store.setCalendarEntries(nextEntries);
        patchCachedEntries((current) => current.filter((entry) => String(entry.id) !== id));
        return true;
      }
      handleError(result.error, 'schedule.error.deleteCalendarEntryFailed');
      return false;
    } catch (e: unknown) {
      handleError(e, 'schedule.error.deleteCalendarEntryFailed');
      return false;
    }
  }

  return {
    fetchCalendarEntries,
    createCalendarEntry,
    updateCalendarEntry,
    deleteCalendarEntry,
  };
}
