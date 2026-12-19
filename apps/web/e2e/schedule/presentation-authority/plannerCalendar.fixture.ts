import { computed, ref } from 'vue';
import {
  projectCalendarEntry,
  projectTaskOccurrence,
  useSchedule,
  type PlannerProductTimePort,
} from '@memoflow/schedule-ui';
import { useScheduleUiHost } from '@memoflow/schedule-ui/host';
import type { Instant } from '@memoflow/time';
import { useTask } from '@memoflow/task-ui';
export { toLocalDateKey } from './useCalendarView.fixture';

// Only owner aggregation is doubled; Schedule and Task reads/actions use production composables.
export function useCalendarView() {
  const scheduleHost = useScheduleUiHost();
  const time: PlannerProductTimePort = {
    combine: (date, hm) =>
      scheduleHost.getProductTime().input.combine(date, hm) as unknown as Instant | null,
  };
  const schedule = useSchedule();
  const task = ['task-quick', 'collision'].includes(
    new URLSearchParams(location.search).get('surface') ?? '',
  )
    ? useTask()
    : null;
  const windowStart = ref<number | null>(null);
  const windowEnd = ref<number | null>(null);
  let loaded = false;
  return {
    projections: computed(() => [
      ...schedule.calendarEntries.value.map(projectCalendarEntry),
      ...(task?.instances.value ?? []).flatMap((occurrence) => {
        const projection = projectTaskOccurrence(
          occurrence,
          task?.templates.value.find((plan) => plan.id === occurrence.planId),
          time,
        );
        return projection ? [projection] : [];
      }),
    ]),
    conflicts: ref([]),
    isLoading: schedule.isLoading,
    windowStart,
    windowEnd,
    async fetchForRange(start: number, end: number, options: { force?: boolean } = {}) {
      windowStart.value = start;
      windowEnd.value = end;
      if (loaded && new URLSearchParams(location.search).has('refreshFailure')) {
        throw new Error('Service-double planner refresh failure');
      }
      await schedule.fetchCalendarEntries(start, end, options);
      if (task)
        await Promise.all([
          task.fetchInstancesByDateRange(start, end, options),
          task.fetchTemplates(),
        ]);
      loaded = true;
    },
  };
}
