import { beforeEach, describe, expect, it } from 'vitest';
import type { CalendarEntryClientDTO } from '@memoflow/schedule-contracts';
import { createTestPinia } from '@memoflow/test-utils';
import { useScheduleStore } from './schedule-store';

describe('useScheduleStore', () => {
  beforeEach(() => {
    createTestPinia();
  });

  it('owns only Planner/Calendar state and common status flags', () => {
    const store = useScheduleStore();
    const entry = { id: 'entry-1' } as CalendarEntryClientDTO;

    store.setCalendarEntries([entry]);
    store.setLoading(true);
    store.setError('failed');

    expect(store.calendarEntries).toEqual([entry]);
    expect(store.isLoading).toBe(true);
    expect(store.error).toBe('failed');
    expect('isInitialized' in store).toBe(false);
    expect('tasks' in store).toBe(false);
    expect('currentTask' in store).toBe(false);
    expect('executions' in store).toBe(false);

    store.reset();
    expect(store.calendarEntries).toEqual([]);
    expect('setInitialized' in store).toBe(false);
  });
});
