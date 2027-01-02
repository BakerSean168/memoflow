/** @vitest-environment happy-dom */
import { defineComponent, h, KeepAlive, nextTick, ref } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ok } from '@memoflow/transport-contracts/result';
import type { CalendarEntryClientDTO } from '@memoflow/schedule-contracts';
import { asYmd } from '@memoflow/time';
import { GOAL_SERVICE_KEY, ROUTINE_SERVICE_KEY } from '@schedule-ui-test-host/di/keys';
import {
  createTestServerStateRuntime,
  SERVER_STATE_IDENTITY_SCOPE_KEY,
  SERVER_STATE_RUNTIME_KEY,
  type ServerStateRuntime,
} from '@schedule-ui-test-host/platform/server-state/index.ts';

const calendarEntries = ref<CalendarEntryClientDTO[]>([]);
const taskInstances = ref([]);
const taskTemplates = ref([]);
const fetchCalendarEntries = vi.fn().mockResolvedValue(undefined);
const fetchInstancesByDateRange = vi.fn().mockResolvedValue(undefined);
const fetchTemplates = vi.fn().mockResolvedValue(undefined);

vi.mock('./useSchedule', () => ({
  useSchedule: () => ({
    calendarEntries,
    isLoading: ref(false),
    fetchCalendarEntries,
  }),
}));

import { useCalendarView } from './useCalendarView';
import { SCHEDULE_UI_HOST_KEY, type ScheduleUiHost } from '../schedule-ui-host';
import { createScheduleUiTestHost } from '../test/test-host';

let scheduleHost!: ScheduleUiHost;

function mountCalendar(
  runtime: ServerStateRuntime,
  goalService: { listGoals: ReturnType<typeof vi.fn> },
  routineService: { getUpcomingOccurrences: ReturnType<typeof vi.fn> },
  identityScope = 'identity-1',
) {
  let api!: ReturnType<typeof useCalendarView>;
  const Host = defineComponent({
    setup() {
      api = useCalendarView();
      return () => h('div');
    },
  });
  const visible = ref(true);
  const cachedHost = { render: () => h(KeepAlive, () => (visible.value ? h(Host) : null)) };
  const wrapper = mount(cachedHost, {
    global: {
      provide: {
        [SCHEDULE_UI_HOST_KEY as symbol]: scheduleHost,
        [GOAL_SERVICE_KEY as symbol]: goalService,
        [ROUTINE_SERVICE_KEY as symbol]: routineService,
        [SERVER_STATE_RUNTIME_KEY as symbol]: runtime,
        [SERVER_STATE_IDENTITY_SCOPE_KEY as symbol]: () => identityScope,
      },
    },
  });
  return { wrapper, api, visible };
}

function routineOccurrence(occurrenceAt: number, revision = 1) {
  return {
    identityId: 'identity-1',
    routineId: 'routine-1',
    occurrenceKey: 'routine-1:wall-clock',
    title: 'Wind down',
    description: null,
    editable: false,
    occurrenceAt,
    endAt: null,
    revision,
  };
}

function routineStartTimes(api: ReturnType<typeof useCalendarView>): number[] {
  return api.projections.value
    .filter((projection) => projection.sourceType === 'routine')
    .map((projection) => Number(projection.start));
}

describe('useCalendarView Planner owner cache', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    calendarEntries.value = [];
    taskInstances.value = [];
    taskTemplates.value = [];
    scheduleHost = createScheduleUiTestHost({
      useTask: () =>
        ({
          instances: taskInstances,
          templates: taskTemplates,
          isLoading: ref(false),
          fetchInstancesByDateRange,
          fetchTemplates,
        }) as never,
    });
  });

  it('coalesces hidden invalidations in the selected week and releases the subscription on close', async () => {
    const runtime = createTestServerStateRuntime();
    const subscribe = vi.spyOn(runtime.dispatcher, 'subscribe');
    const { api, wrapper, visible } = mountCalendar(
      runtime,
      { listGoals: vi.fn().mockResolvedValue(ok({ goals: [], pagination: { hasMore: false } })) },
      { getUpcomingOccurrences: vi.fn().mockResolvedValue(ok({ occurrences: [] })) },
    );
    const start = Date.UTC(2026, 8, 28);
    const end = start + 7 * 86400000;
    const invalidate = () =>
      runtime.dispatcher.invalidate({
        target: 'schedule-calendar',
        identityScope: 'identity-1',
        source: 'powersync',
      });
    await api.fetchForRange(start, end);
    for (let round = 1; round <= 3; round++) {
      visible.value = false;
      await nextTick();
      await invalidate();
      await invalidate();
      expect(fetchCalendarEntries).toHaveBeenCalledTimes(round);
      visible.value = true;
      await flushPromises();
      expect(fetchCalendarEntries).toHaveBeenCalledTimes(round + 1);
      expect(fetchCalendarEntries).toHaveBeenLastCalledWith(start, end, {});
    }
    expect(subscribe).toHaveBeenCalledTimes(1);
    wrapper.unmount();
    await invalidate();
    expect(fetchCalendarEntries).toHaveBeenCalledTimes(4);
    runtime.dispose();
  });

  it('does not re-request Goal/Routine owner reads when the shell consumer remounts', async () => {
    const runtime = createTestServerStateRuntime();
    const goalService = {
      listGoals: vi.fn().mockResolvedValue(
        ok({
          goals: [],
          pagination: { page: 1, pageSize: 100, total: 0, hasMore: false },
        }),
      ),
    };
    const routineService = {
      getUpcomingOccurrences: vi.fn().mockResolvedValue(ok({ occurrences: [] })),
    };
    const now = Date.UTC(2026, 8, 28, 10, 0);

    const first = mountCalendar(runtime, goalService, routineService);
    await first.api.ensureTodayLoaded(now);
    expect(goalService.listGoals).toHaveBeenCalledTimes(1);
    expect(routineService.getUpcomingOccurrences).toHaveBeenCalledTimes(1);
    first.wrapper.unmount();

    const second = mountCalendar(runtime, goalService, routineService);
    await second.api.ensureTodayLoaded(now);
    expect(goalService.listGoals).toHaveBeenCalledTimes(1);
    expect(routineService.getUpcomingOccurrences).toHaveBeenCalledTimes(1);

    second.wrapper.unmount();
    runtime.dispose();
  });
  it('re-reads only changed owners in the active window even when today is already covered', async () => {
    const runtime = createTestServerStateRuntime();
    const goals = {
      listGoals: vi.fn().mockResolvedValue(ok({ goals: [], pagination: { hasMore: false } })),
    };
    const routines = { getUpcomingOccurrences: vi.fn().mockResolvedValue(ok({ occurrences: [] })) };
    const { api, wrapper } = mountCalendar(runtime, goals, routines);
    const now = Date.UTC(2026, 8, 28, 10, 0);
    await api.ensureTodayLoaded(now);
    await api.ensureTodayLoaded(now);
    const start = api.windowStart.value;
    const end = api.windowEnd.value;
    await runtime.dispatcher.invalidate({
      target: 'schedule-calendar',
      identityScope: 'identity-2',
      source: 'powersync',
    });
    expect(fetchCalendarEntries).toHaveBeenCalledTimes(1);
    await runtime.dispatcher.invalidate({
      target: 'schedule-calendar',
      identityScope: 'identity-1',
      source: 'powersync',
    });
    expect(fetchCalendarEntries).toHaveBeenCalledTimes(2);
    expect(fetchCalendarEntries).toHaveBeenLastCalledWith(start, end);
    expect(fetchInstancesByDateRange).toHaveBeenCalledTimes(1);
    await runtime.dispatcher.invalidate({
      target: 'task-plan',
      identityScope: 'identity-1',
      source: 'mutation',
    });
    expect(fetchInstancesByDateRange).toHaveBeenCalledTimes(2);
    expect(fetchInstancesByDateRange).toHaveBeenLastCalledWith(start, end);
    expect(goals.listGoals).toHaveBeenCalledTimes(1);
    expect(routines.getUpcomingOccurrences).toHaveBeenCalledTimes(1);
    await api.fetchForRange(start, end + 6 * 86400000);
    await runtime.dispatcher.invalidate({
      target: 'task-occurrence',
      identityScope: 'identity-1',
      source: 'powersync',
    });
    expect(fetchInstancesByDateRange).toHaveBeenLastCalledWith(start, end + 6 * 86400000);
    wrapper.unmount();
    await runtime.dispatcher.invalidate({
      target: 'schedule-calendar',
      identityScope: 'identity-1',
      source: 'powersync',
    });
    expect(fetchCalendarEntries).toHaveBeenCalledTimes(3);
    runtime.dispose();
  });

  it('forces canonical Schedule/Task/Goal/Routine reads after a stale owner outcome', async () => {
    const runtime = createTestServerStateRuntime();
    const goalService = {
      listGoals: vi.fn().mockResolvedValue(ok({ goals: [], pagination: { hasMore: false } })),
    };
    const routineService = {
      getUpcomingOccurrences: vi.fn().mockResolvedValue(ok({ occurrences: [] })),
    };
    const { wrapper, api } = mountCalendar(runtime, goalService, routineService);
    const start = Date.UTC(2026, 8, 28);
    const end = Date.UTC(2026, 8, 29);
    await api.fetchForRange(start, end);
    await api.fetchForRange(start, end, { force: true });
    expect(fetchCalendarEntries).toHaveBeenLastCalledWith(start, end, { force: true });
    expect(fetchInstancesByDateRange).toHaveBeenLastCalledWith(start, end, { force: true });
    expect(goalService.listGoals).toHaveBeenCalledTimes(2);
    expect(routineService.getUpcomingOccurrences).toHaveBeenCalledTimes(2);
    wrapper.unmount();
    runtime.dispose();
  });
  it('retains loaded marker projections when forced canonical reads fail, then accepts an authoritative empty result', async () => {
    const runtime = createTestServerStateRuntime();
    const goalService = {
      listGoals: vi.fn().mockResolvedValue(
        ok({
          goals: [
            {
              id: 'goal',
              identityId: 'identity-1',
              name: 'Goal',
              status: 'InProgress',
              start: { kind: 'day', date: '2026-09-28' },
              target: null,
              version: 3,
            },
          ],
          pagination: { hasMore: false },
        }),
      ),
    };
    const routineService = {
      getUpcomingOccurrences: vi.fn().mockResolvedValue(
        ok({
          occurrences: [
            {
              identityId: 'identity-1',
              routineId: 'routine',
              occurrenceKey: 'routine-1',
              title: 'Routine',
              description: null,
              editable: false,
              occurrenceAt: Date.UTC(2026, 8, 28, 12),
              endAt: null,
              revision: 2,
            },
          ],
        }),
      ),
    };
    const { wrapper, api } = mountCalendar(runtime, goalService, routineService);
    const start = Date.UTC(2026, 8, 28);
    const end = Date.UTC(2026, 8, 29);
    await api.fetchForRange(start, end);
    const before = structuredClone(api.projections.value);
    expect(before.map((p) => p.sourceType)).toEqual(['goal', 'routine']);
    goalService.listGoals.mockRejectedValueOnce(new Error('offline'));
    routineService.getUpcomingOccurrences.mockRejectedValueOnce(new Error('offline'));
    const refreshed = await Promise.allSettled([api.fetchForRange(start, end, { force: true })]);
    expect(api.projections.value).toEqual(before);
    expect(refreshed[0]?.status).toBe('rejected');
    goalService.listGoals.mockResolvedValueOnce(ok({ goals: [], pagination: { hasMore: false } }));
    routineService.getUpcomingOccurrences.mockResolvedValueOnce(ok({ occurrences: [] }));
    await api.fetchForRange(start, end, { force: true });
    expect(api.projections.value).toEqual([]);
    wrapper.unmount();
    runtime.dispose();
  });

  it('refreshes an already-mounted Planner range when a committed Routine mutation invalidates it', async () => {
    const runtime = createTestServerStateRuntime();
    const goalService = {
      listGoals: vi.fn().mockResolvedValue(ok({ goals: [], pagination: { hasMore: false } })),
    };
    const occurrenceAt = ref(Date.UTC(2026, 8, 28, 23, 50));
    const routineService = {
      getUpcomingOccurrences: vi.fn(async () =>
        ok({ occurrences: [routineOccurrence(occurrenceAt.value)] }),
      ),
    };
    const { wrapper, api } = mountCalendar(runtime, goalService, routineService);
    const start = Date.UTC(2026, 8, 28);
    const end = Date.UTC(2026, 8, 29);

    await api.fetchForRange(start, end);
    expect(routineStartTimes(api)).toEqual([occurrenceAt.value]);

    // Config edit 23:50 → 23:30 while the Planner stays mounted inside the 30s stale window.
    occurrenceAt.value = Date.UTC(2026, 8, 28, 23, 30);
    await runtime.dispatcher.invalidate({
      target: 'routine-upcoming',
      identityScope: 'identity-1',
      source: 'mutation',
    });

    await vi.waitFor(() => expect(routineStartTimes(api)).toEqual([occurrenceAt.value]));
    expect(routineService.getUpcomingOccurrences).toHaveBeenCalledTimes(2);
    expect(api.ownerReadError.value).toBeNull();

    // Re-entering the same range keeps reading the new projection without a restart.
    await api.fetchForRange(start, end);
    expect(routineStartTimes(api)).toEqual([occurrenceAt.value]);
    expect(routineService.getUpcomingOccurrences).toHaveBeenCalledTimes(2);

    wrapper.unmount();
    runtime.dispose();
  });

  it('refreshes Goal date markers when a Goal change invalidates the owner facts', async () => {
    const runtime = createTestServerStateRuntime();
    const goalService = {
      listGoals: vi.fn().mockResolvedValue(ok({ goals: [], pagination: { hasMore: false } })),
    };
    const routineService = {
      getUpcomingOccurrences: vi.fn().mockResolvedValue(ok({ occurrences: [] })),
    };
    const { wrapper, api } = mountCalendar(runtime, goalService, routineService);
    await api.fetchForRange(Date.UTC(2026, 8, 28), Date.UTC(2026, 8, 29));
    expect(goalService.listGoals).toHaveBeenCalledTimes(1);

    // Goal moved/deleted locally or via sync while the capsule stays mounted.
    await runtime.dispatcher.invalidate({
      target: 'goal-home',
      identityScope: 'identity-1',
      source: 'powersync',
    });
    await vi.waitFor(() => expect(goalService.listGoals).toHaveBeenCalledTimes(2));
    expect(api.ownerReadError.value).toBeNull();

    wrapper.unmount();
    runtime.dispose();
  });

  it('ignores a Routine invalidation for another identity', async () => {
    const runtime = createTestServerStateRuntime();
    const goalService = {
      listGoals: vi.fn().mockResolvedValue(ok({ goals: [], pagination: { hasMore: false } })),
    };
    const routineService = {
      getUpcomingOccurrences: vi
        .fn()
        .mockResolvedValue(ok({ occurrences: [routineOccurrence(Date.UTC(2026, 8, 28, 23, 50))] })),
    };
    const { wrapper, api } = mountCalendar(runtime, goalService, routineService);
    await api.fetchForRange(Date.UTC(2026, 8, 28), Date.UTC(2026, 8, 29));

    await runtime.dispatcher.invalidate({
      target: 'routine-upcoming',
      identityScope: 'identity-2',
      source: 'mutation',
    });
    await flushPromises();

    expect(routineService.getUpcomingOccurrences).toHaveBeenCalledTimes(1);
    wrapper.unmount();
    runtime.dispose();
  });

  it('keeps the current marker data and reports a failed owner refresh', async () => {
    const runtime = createTestServerStateRuntime();
    const goalService = {
      listGoals: vi.fn().mockResolvedValue(ok({ goals: [], pagination: { hasMore: false } })),
    };
    const original = Date.UTC(2026, 8, 28, 23, 50);
    const routineService = {
      getUpcomingOccurrences: vi
        .fn()
        .mockResolvedValueOnce(ok({ occurrences: [routineOccurrence(original)] })),
    };
    const { wrapper, api } = mountCalendar(runtime, goalService, routineService);
    await api.fetchForRange(Date.UTC(2026, 8, 28), Date.UTC(2026, 8, 29));

    routineService.getUpcomingOccurrences.mockRejectedValueOnce(new Error('offline'));
    await runtime.dispatcher.invalidate({
      target: 'routine-upcoming',
      identityScope: 'identity-1',
      source: 'powersync',
    });

    await vi.waitFor(() => expect(api.ownerReadError.value).not.toBeNull());
    expect(routineStartTimes(api)).toEqual([original]);
    wrapper.unmount();
    runtime.dispose();
  });

  it('never lets a superseded Routine read overwrite the current range', async () => {
    const runtime = createTestServerStateRuntime();
    const goalService = {
      listGoals: vi.fn().mockResolvedValue(ok({ goals: [], pagination: { hasMore: false } })),
    };
    const stale = Date.UTC(2026, 8, 28, 23, 50);
    const fresh = Date.UTC(2026, 8, 29, 0, 10);
    let releaseStale!: () => void;
    const routineService = {
      getUpcomingOccurrences: vi
        .fn()
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              releaseStale = () => resolve(ok({ occurrences: [routineOccurrence(stale)] }));
            }),
        )
        .mockImplementation(async () => ok({ occurrences: [routineOccurrence(fresh)] })),
    };
    const { wrapper, api } = mountCalendar(runtime, goalService, routineService);

    const staleRead = api.fetchForRange(Date.UTC(2026, 8, 28), Date.UTC(2026, 8, 29));
    await api.fetchForRange(Date.UTC(2026, 8, 29), Date.UTC(2026, 8, 30));
    expect(routineStartTimes(api)).toEqual([fresh]);

    releaseStale();
    await staleRead;
    await flushPromises();
    expect(routineStartTimes(api)).toEqual([fresh]);

    wrapper.unmount();
    runtime.dispose();
  });

  it('scopes each instance to its own window when the shared store holds the union', async () => {
    const runtime = createTestServerStateRuntime();
    const goalService = {
      listGoals: vi.fn().mockResolvedValue(ok({ goals: [], pagination: { hasMore: false } })),
    };
    const routineService = {
      getUpcomingOccurrences: vi.fn().mockResolvedValue(ok({ occurrences: [] })),
    };
    const mondayEntry: CalendarEntryClientDTO = {
      id: 'schedule-monday' as CalendarEntryClientDTO['id'],
      identityId: 'identity-1' as CalendarEntryClientDTO['identityId'],
      title: 'Monday schedule',
      range: {
        kind: 'Timed',
        start: Date.UTC(2026, 8, 28, 10, 0),
        end: Date.UTC(2026, 8, 28, 11, 0),
      },
      version: 1,
      createdAt: Date.UTC(2026, 8, 1),
      updatedAt: Date.UTC(2026, 8, 1),
    };
    const fridayEntry: CalendarEntryClientDTO = {
      ...mondayEntry,
      id: 'schedule-friday' as CalendarEntryClientDTO['id'],
      title: 'Friday schedule',
      range: { kind: 'AllDay', start: asYmd('2026-10-02'), end: null },
    };
    const nextMondayEntry: CalendarEntryClientDTO = {
      ...mondayEntry,
      id: 'schedule-next-monday' as CalendarEntryClientDTO['id'],
      title: 'Next Monday schedule',
      range: {
        kind: 'Timed',
        start: Date.UTC(2026, 9, 5, 10, 0),
        end: Date.UTC(2026, 9, 5, 11, 0),
      },
    };
    // The shared store already holds the union of fetched windows.
    calendarEntries.value = [mondayEntry, fridayEntry, nextMondayEntry];
    const weekStart = Date.UTC(2026, 8, 28);
    const weekEnd = Date.UTC(2026, 9, 5);

    const week = mountCalendar(runtime, goalService, routineService);
    await week.api.fetchForRange(weekStart, weekEnd);
    const weekScheduleIds = () =>
      week.api.projections.value
        .filter((projection) => projection.sourceType === 'schedule')
        .map((projection) => projection.sourceId)
        .sort();
    expect(weekScheduleIds()).toEqual(['schedule-friday', 'schedule-monday']);

    // The shell capsule's today-only read must not collapse the week view,
    // and the capsule itself only sees today.
    const capsule = mountCalendar(runtime, goalService, routineService);
    await capsule.api.ensureTodayLoaded(Date.UTC(2026, 9, 2, 12, 0));
    expect(
      capsule.api.projections.value
        .filter((projection) => projection.sourceType === 'schedule')
        .map((projection) => projection.sourceId),
    ).toEqual(['schedule-friday']);
    expect(weekScheduleIds()).toEqual(['schedule-friday', 'schedule-monday']);

    week.wrapper.unmount();
    capsule.wrapper.unmount();
    runtime.dispose();
  });
  it.each([
    ['routine-first', 'routine-first'],
    ['routine-first', 'goal-first'],
    ['goal-first', 'routine-first'],
    ['goal-first', 'goal-first'],
  ] as const)(
    'keeps owner refreshes when %s starts and %s finishes first',
    async (order, finishing) => {
      const runtime = createTestServerStateRuntime();
      const goal = {
        id: 'goal',
        identityId: 'identity-1',
        name: 'Goal',
        status: 'InProgress',
        start: { kind: 'day', date: '2026-09-28' },
        target: null,
        version: 1,
      };
      const goals = {
        listGoals: vi.fn().mockResolvedValue(ok({ goals: [goal], pagination: { hasMore: false } })),
      };
      const start = Date.UTC(2026, 8, 28);
      const oldTime = start + 3600000;
      const newTime = start + 7200000;
      const routines = {
        getUpcomingOccurrences: vi
          .fn()
          .mockResolvedValue(ok({ occurrences: [routineOccurrence(oldTime)] })),
      };
      const { api, wrapper } = mountCalendar(runtime, goals, routines);
      try {
        await api.fetchForRange(start, start + 86400000);
        let complete!: (value: unknown) => void;
        routines.getUpcomingOccurrences.mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              complete = resolve;
            }),
        );
        let completeGoals!: (value: unknown) => void;
        goals.listGoals.mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              completeGoals = resolve;
            }),
        );
        const targets =
          order === 'routine-first'
            ? (['routine-upcoming', 'goal-home'] as const)
            : (['goal-home', 'routine-upcoming'] as const);
        for (const target of targets)
          await runtime.dispatcher.invalidate({
            target,
            identityScope: 'identity-1',
            source: 'powersync',
          });
        await vi.waitFor(() => {
          expect(routines.getUpcomingOccurrences).toHaveBeenCalledTimes(2);
          expect(goals.listGoals).toHaveBeenCalledTimes(2);
        });
        const resolveGoal = () => completeGoals(ok({ goals: [], pagination: { hasMore: false } }));
        const resolveRoutine = () => complete(ok({ occurrences: [routineOccurrence(newTime)] }));
        if (finishing === 'goal-first') {
          resolveGoal();
          await flushPromises();
          resolveRoutine();
        } else {
          resolveRoutine();
          await flushPromises();
          resolveGoal();
        }
        await flushPromises();
        expect(routineStartTimes(api)).toEqual([newTime]);
        expect(
          api.projections.value.filter((projection) => projection.sourceType === 'goal'),
        ).toEqual([]);
      } finally {
        wrapper.unmount();
        runtime.dispose();
      }
    },
  );
});
