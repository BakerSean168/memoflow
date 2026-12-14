/** Planner/Calendar state container. Temporal Engine worker state is not product UI state. */
import { defineStore } from 'pinia';
import type { CalendarEntryClientDTO } from '@memoflow/schedule-contracts';

export interface ScheduleState {
  calendarEntries: CalendarEntryClientDTO[];
  isLoading: boolean;
  error: string | null;
}

export const useScheduleStore = defineStore('schedule', {
  state: (): ScheduleState => ({
    calendarEntries: [],
    isLoading: false,
    error: null,
  }),
  actions: {
    setCalendarEntries(items: CalendarEntryClientDTO[]) {
      this.calendarEntries = items;
    },
    setLoading(v: boolean) {
      this.isLoading = v;
    },
    setError(e: string | null) {
      this.error = e;
    },
    reset() {
      this.$reset();
    },
  },
});

export type ScheduleStoreType = ReturnType<typeof useScheduleStore>;
