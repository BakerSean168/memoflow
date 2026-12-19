/** @vitest-environment happy-dom */
import { defineComponent, h, nextTick, ref } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ok, ResultErrors } from '@memoflow/transport-contracts/result';
import { GOAL_SERVICE_KEY, ROUTINE_SERVICE_KEY } from '@schedule-ui-test-host/di/keys';
import {
  createTestServerStateRuntime,
  SERVER_STATE_IDENTITY_SCOPE_KEY,
  SERVER_STATE_RUNTIME_KEY,
  type ServerStateRuntime,
} from '@schedule-ui-test-host/platform/server-state/index.ts';

const calendarEntries = ref([]);
const taskInstances = ref([]);
const taskTemplates = ref<Array<Record<string, unknown>>>([]);
const taskError = ref<unknown>(null);
const fetchCalendarEntries = vi.fn().mockResolvedValue(undefined);
const fetchInstancesByDateRange = vi.fn().mockResolvedValue(undefined);
const fetchTemplates = vi.fn().mockResolvedValue(undefined);

vi.mock('./useSchedule', () => ({
  useSchedule: () => ({
    calendarEntries,
    isLoading: ref(false),
    error: ref(null),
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
  scope: { value: string },
) {
  let api!: ReturnType<typeof useCalendarView>;
  const Host = defineComponent({
    setup() {
      api = useCalendarView();
      return () => h('div');
    },
  });
  const wrapper = mount(Host, {
    global: {
      provide: {
        [SCHEDULE_UI_HOST_KEY as symbol]: scheduleHost,
        [GOAL_SERVICE_KEY as symbol]: goalService,
        [ROUTINE_SERVICE_KEY as symbol]: routineService,
        [SERVER_STATE_RUNTIME_KEY as symbol]: runtime,
        [SERVER_STATE_IDENTITY_SCOPE_KEY as symbol]: () => scope.value,
      },
    },
  });
  return { wrapper, api };
}

function goalFact(id: string) {
  return {
    id,
    identityId: 'identity-1',
    name: `Goal ${id}`,
    status: 'InProgress',
    start: { kind: 'day', date: '2026-09-28' },
    target: null,
    version: 1,
  };
}

const start = Date.UTC(2026, 8, 28);
const end = Date.UTC(2026, 8, 29);

describe('useCalendarView capsule read state', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    calendarEntries.value = [];
    taskInstances.value = [];
    taskTemplates.value = [];
    taskError.value = null;
    fetchCalendarEntries.mockResolvedValue(undefined);
    fetchInstancesByDateRange.mockResolvedValue(undefined);
    fetchTemplates.mockResolvedValue(undefined);
    scheduleHost = createScheduleUiTestHost({
      useTask: () =>
        ({
          instances: taskInstances,
          templates: taskTemplates,
          isLoading: ref(false),
          error: taskError,
          fetchInstancesByDateRange,
          fetchTemplates,
        }) as never,
    });
  });

  function services() {
    return {
      goal: {
        listGoals: vi.fn().mockResolvedValue(ok({ goals: [], pagination: { hasMore: false } })),
      },
      routine: { getUpcomingOccurrences: vi.fn().mockResolvedValue(ok({ occurrences: [] })) },
    };
  }

  it('surfaces partial source failures while keeping healthy sources', async () => {
    const runtime = createTestServerStateRuntime();
    const { goal, routine } = services();
    const { wrapper, api } = mountCalendar(runtime, goal, routine, ref('identity-1'));
    taskError.value = 'Task read failed';
    await api.fetchForRange(start, end);

    expect(api.hasLoaded.value).toBe(true);
    expect(api.hasReadError.value).toBe(true);
    expect(api.partialFailure.value).toBe(true);
    expect(api.accessDenied.value).toBe(false);
    expect(api.sourceReadState.value).toMatchObject({
      schedule: 'ok',
      taskOccurrences: 'error',
      taskPlans: 'error',
      goals: 'ok',
      routines: 'ok',
    });
    wrapper.unmount();
    runtime.dispose();
  });

  it('detects explicit access denial without turning it into a partial failure', async () => {
    const runtime = createTestServerStateRuntime();
    const { routine } = services();
    const goal = { listGoals: vi.fn().mockResolvedValue(ResultErrors.forbidden()) };
    const { wrapper, api } = mountCalendar(runtime, goal, routine, ref('identity-1'));
    await api.fetchForRange(start, end);

    expect(api.accessDenied.value).toBe(true);
    expect(api.sourceReadState.value.goals).toBe('error');
    expect(api.hasLoaded.value).toBe(true);
    wrapper.unmount();
    runtime.dispose();
  });

  it('flags the conservative task-plan source limit', async () => {
    const runtime = createTestServerStateRuntime();
    const { goal, routine } = services();
    taskTemplates.value = Array.from({ length: 200 }, (_, index) => ({
      id: `plan-${index}`,
      name: `Plan ${index}`,
    }));
    const { wrapper, api } = mountCalendar(runtime, goal, routine, ref('identity-1'));
    await api.fetchForRange(start, end);

    expect(api.sourceLimitReached.value).toBe(true);
    wrapper.unmount();
    runtime.dispose();
  });

  it('retries through a forced read of the current range', async () => {
    const runtime = createTestServerStateRuntime();
    const { goal, routine } = services();
    const { wrapper, api } = mountCalendar(runtime, goal, routine, ref('identity-1'));
    await api.fetchForRange(start, end);
    await api.retryCurrentRange();

    expect(fetchCalendarEntries).toHaveBeenLastCalledWith(start, end, { force: true });
    expect(fetchInstancesByDateRange).toHaveBeenLastCalledWith(start, end, { force: true });
    wrapper.unmount();
    runtime.dispose();
  });

  it('fails closed without an identity and never reads owner services', async () => {
    const runtime = createTestServerStateRuntime();
    const { goal, routine } = services();
    const { wrapper, api } = mountCalendar(runtime, goal, routine, ref(''));
    await api.fetchForRange(start, end);

    expect(api.noIdentity.value).toBe(true);
    expect(api.hasLoaded.value).toBe(false);
    expect(api.projections.value).toEqual([]);
    expect(fetchCalendarEntries).not.toHaveBeenCalled();
    expect(goal.listGoals).not.toHaveBeenCalled();
    expect(routine.getUpcomingOccurrences).not.toHaveBeenCalled();
    wrapper.unmount();
    runtime.dispose();
  });

  it('clears the previous identity facts and ignores a late response', async () => {
    const runtime = createTestServerStateRuntime();
    const { routine } = services();
    const scope = ref('identity-1');
    let releaseStale!: (value: unknown) => void;
    let releaseNext!: (value: unknown) => void;
    const goal = {
      listGoals: vi
        .fn()
        .mockResolvedValueOnce(ok({ goals: [goalFact('first')], pagination: { hasMore: false } }))
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              releaseStale = resolve;
            }),
        )
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              releaseNext = resolve;
            }),
        )
        .mockResolvedValue(ok({ goals: [], pagination: { hasMore: false } })),
    };
    const { wrapper, api } = mountCalendar(runtime, goal, routine, scope);

    await api.fetchForRange(start, end);
    expect(api.projections.value.filter((item) => item.sourceType === 'goal')).toHaveLength(1);

    const staleRead = api.fetchForRange(start, end, { force: true });
    await vi.waitFor(() => expect(goal.listGoals).toHaveBeenCalledTimes(2));

    scope.value = 'identity-2';
    await nextTick();
    expect(api.hasLoaded.value).toBe(false);
    expect(api.projections.value).toEqual([]);

    releaseNext(ok({ goals: [], pagination: { hasMore: false } }));
    await vi.waitFor(() => expect(api.hasLoaded.value).toBe(true));
    releaseStale(ok({ goals: [goalFact('stale')], pagination: { hasMore: false } }));
    await staleRead;
    await flushPromises();

    expect(api.projections.value.filter((item) => item.sourceType === 'goal')).toHaveLength(0);
    wrapper.unmount();
    runtime.dispose();
  });
});
