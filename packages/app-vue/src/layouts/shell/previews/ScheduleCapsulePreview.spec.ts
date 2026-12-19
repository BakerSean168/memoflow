import { flushPromises, mount } from '@vue/test-utils';
import { ref } from 'vue';
import { createI18n } from 'vue-i18n';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDefaultUserPreferenceProfile } from '@memoflow/setting-contracts';
import { setProductTimePreferences } from '../../../shared/utils/product-time';
import { createScheduleUiHost } from '../../../di/schedule-ui-host';
import { SCHEDULE_UI_HOST_KEY } from '@memoflow/schedule-ui/host';
import type {
  CalendarEventItem,
  CalendarEventProjection,
  PlannerSourceType,
} from '@memoflow/schedule-ui';
import ScheduleCapsulePreview from './ScheduleCapsulePreview.vue';

const scheduleHost = createScheduleUiHost();

const projections = ref<CalendarEventProjection[]>([]);
const capsuleEvents = ref<CalendarEventItem[]>([]);
const ensureTodayLoaded = vi.fn();
const retryCurrentRange = vi.fn();
const isLoading = ref(false);
const hasLoaded = ref(false);
const isRefreshing = ref(false);
const hasReadError = ref(false);
const partialFailure = ref(false);
const accessDenied = ref(false);
const noIdentity = ref(false);
const sourceLimitReached = ref(false);

const useCalendarView = vi.fn(() => ({
  projections,
  capsuleEvents,
  ensureTodayLoaded,
  retryCurrentRange,
  isLoading,
  hasLoaded,
  isRefreshing,
  hasReadError,
  partialFailure,
  accessDenied,
  noIdentity,
  sourceLimitReached,
  sourceReadState: ref({}),
  fetchForRange: vi.fn(),
  windowStart: ref(0),
  windowEnd: ref(0),
}));

vi.mock('@memoflow/schedule-ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@memoflow/schedule-ui')>()),
  useCalendarView: () => useCalendarView(),
}));

const i18n = createI18n({
  legacy: false,
  locale: 'en-US',
  messages: {
    'en-US': {
      nav: { schedule: 'Schedule' },
      shell: {
        preview: { allDay: 'All day' },
        schedule: {
          today: 'Today',
          emptyToday: 'Nothing left on today’s schedule',
          groupAllDay: 'All day',
          groupInProgress: 'In progress',
          groupUpcoming: 'Upcoming',
          nextItem: 'Next up',
          conflict: 'Overlaps',
          yesterday: 'Yesterday',
          tomorrow: 'Tomorrow',
          refreshing: 'Updating…',
          refreshFailed: 'Update failed',
          partialSourcesFailed: 'Some sources didn’t update',
          sourceLimit: 'Some sources may be incomplete',
          unavailable: 'Schedule is unavailable',
          loginToView: 'Sign in to view your schedule',
          noPermission: 'No permission to view this schedule',
        },
      },
      common: { retry: 'Retry' },
      schedule: {
        source: { schedule: 'Schedule', task: 'Task', goal: 'Goal', routine: 'Routine' },
      },
    },
  },
});

const now = Date.UTC(2026, 11, 3, 12, 0);
const minute = 60_000;
const hour = 60 * minute;
const today = '2026-12-03';
const tomorrow = '2026-12-04';
const yesterday = '2026-12-02';

interface RowOptions {
  source?: PlannerSourceType;
  id: string;
  title?: string;
  start: number | string;
  end?: number | string | null;
  allDay?: boolean;
  status?: string;
  conflict?: boolean;
}

function ymdToMs(ymd: string): number {
  const [year, month, day] = ymd.split('-').map(Number);
  return Date.UTC(year!, month! - 1, day!);
}

function row(options: RowOptions): {
  projection: CalendarEventProjection;
  event: CalendarEventItem;
} {
  const source = options.source ?? 'schedule';
  const allDay = options.allDay ?? typeof options.start === 'string';
  const startTime = allDay ? ymdToMs(String(options.start)) : Number(options.start);
  const endTime = allDay
    ? ymdToMs(String(options.end ?? options.start)) + 24 * hour - 1
    : Number(options.end ?? startTime + 30 * minute);
  const projection = {
    identityId: 'identity-1',
    sourceType: source,
    sourceId: options.id,
    title: options.title ?? `Event ${options.id}`,
    allDay,
    start: allDay ? String(options.start) : startTime,
    end: options.end == null ? null : allDay ? String(options.end) : Number(options.end),
    occupancy: source === 'schedule' && !allDay ? 'blocking' : 'marker',
    displayMetadata: {
      semantic:
        source === 'schedule'
          ? 'calendar-entry'
          : source === 'task'
            ? 'task-occurrence'
            : source === 'goal'
              ? 'goal-target'
              : 'routine-wall-clock',
      subtitle: null,
      tone: 'default',
      status: options.status ?? null,
    },
    editableCapabilities: { move: false, resize: false },
    ownerCommandTarget: {
      ownerType:
        source === 'schedule'
          ? 'schedule.calendar-entry'
          : source === 'task'
            ? 'task.occurrence'
            : source === 'goal'
              ? 'goal.goal'
              : 'routine.routine',
      ownerId: options.id,
    },
    revision: 1,
  } as unknown as CalendarEventProjection;
  const event: CalendarEventItem = {
    id: `${source}-${options.id}`,
    title: options.title ?? `Event ${options.id}`,
    startTime,
    endTime,
    displayMode: allDay ? 'all-day' : 'timed',
    source,
    originalId: options.id,
    sourceId: options.id,
    hasConflict: options.conflict,
  };
  return { projection, event };
}

function setRows(rows: Array<{ projection: CalendarEventProjection; event: CalendarEventItem }>) {
  projections.value = rows.map((item) => item.projection);
  capsuleEvents.value = rows.map((item) => item.event);
}

function mountPreview() {
  return mount(ScheduleCapsulePreview, {
    global: {
      plugins: [i18n],
      provide: { [SCHEDULE_UI_HOST_KEY as symbol]: scheduleHost },
    },
  });
}

describe('ScheduleCapsulePreview grouped schedule', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const profile = createDefaultUserPreferenceProfile();
    setProductTimePreferences({
      ...profile,
      regional: { ...profile.regional, timeZone: 'UTC' },
    });
    projections.value = [];
    capsuleEvents.value = [];
    isLoading.value = false;
    hasLoaded.value = false;
    isRefreshing.value = false;
    hasReadError.value = false;
    partialFailure.value = false;
    accessDenied.value = false;
    noIdentity.value = false;
    sourceLimitReached.value = false;
    retryCurrentRange.mockResolvedValue(undefined);
    ensureTodayLoaded.mockImplementation(async () => {
      hasLoaded.value = true;
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.resetAllMocks();
    setProductTimePreferences(createDefaultUserPreferenceProfile());
  });

  it('renders all-day, in-progress and upcoming groups from canonical projections', async () => {
    setRows([
      row({ id: 'allday', title: 'Team offsite', start: today, allDay: true, source: 'goal' }),
      row({
        id: 'running',
        title: 'Design review',
        start: now - 30 * minute,
        end: now + 30 * minute,
      }),
      row({ id: 'next', title: 'Standup', start: now + 60 * minute, end: now + 90 * minute }),
      row({
        id: 'later',
        title: 'Submit review',
        start: now + 4 * hour,
        source: 'task',
        status: 'Pending',
      }),
      row({ id: 'ended', title: 'Morning sync', start: now - 3 * hour, end: now - 2 * hour }),
      row({ id: 'point-past', title: 'Past check-in', start: now - hour, source: 'routine' }),
      row({ id: 'tomorrow', title: 'Tomorrow plan', start: now + 24 * hour }),
    ]);
    const wrapper = mountPreview();
    await flushPromises();

    expect(wrapper.get('[data-capsule-preview-header]').text()).toContain('Schedule');
    expect(wrapper.find('[data-capsule-preview-summary]').exists()).toBe(false);
    const allDayHeader = wrapper.get('[data-testid="schedule-capsule-group-all-day"] p');
    expect(allDayHeader.text()).toContain('All day');
    expect(allDayHeader.text()).toContain('1');
    expect(allDayHeader.attributes('aria-label')).toBe('All day 1');
    const progressHeader = wrapper.get('[data-testid="schedule-capsule-group-in-progress"] p');
    expect(progressHeader.text()).toContain('In progress');
    expect(progressHeader.text()).toContain('1');
    expect(progressHeader.attributes('aria-label')).toBe('In progress 1');
    const upcomingHeader = wrapper.get('[data-testid="schedule-capsule-group-upcoming"] p');
    expect(upcomingHeader.text()).toContain('Upcoming');
    expect(upcomingHeader.text()).toContain('2');
    expect(upcomingHeader.attributes('aria-label')).toBe('Upcoming 2');
    expect(wrapper.find('[data-testid="schedule-capsule-event-schedule-ended"]').exists()).toBe(
      false,
    );
    expect(wrapper.find('[data-testid="schedule-capsule-event-routine-point-past"]').exists()).toBe(
      false,
    );
    expect(wrapper.find('[data-testid="schedule-capsule-event-schedule-tomorrow"]').exists()).toBe(
      false,
    );
    // Simplified rows carry only the source icon on the left; the former
    // "Next up" marker is gone and all-day rows show no time element.
    expect(
      wrapper
        .get('[data-testid="schedule-capsule-event-schedule-next"]')
        .findAll('[data-testid="schedule-capsule-meta"]')
        .map((meta) => meta.attributes('aria-label')),
    ).toEqual(['Schedule']);
    expect(
      wrapper
        .get('[data-testid="schedule-capsule-event-task-later"]')
        .findAll('[data-testid="schedule-capsule-meta"]')
        .map((meta) => meta.attributes('aria-label')),
    ).toEqual(['Task']);
    const allDayRow = wrapper.get('[data-testid="schedule-capsule-event-goal-allday"]');
    expect(
      allDayRow
        .findAll('[data-testid="schedule-capsule-meta"]')
        .map((meta) => meta.attributes('aria-label')),
    ).toEqual(['Goal']);
    expect(allDayRow.find('[data-testid="schedule-capsule-time"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it('regroups as the shared clock advances while the preview stays open', async () => {
    setRows([row({ id: 'soon', title: 'Soon', start: now + 5 * minute, end: now + 10 * minute })]);
    const wrapper = mountPreview();
    await flushPromises();
    expect(wrapper.find('[data-testid="schedule-capsule-group-upcoming"]').exists()).toBe(true);

    // Past the end: the minute tick must drop it without reopening the preview.
    await vi.advanceTimersByTimeAsync(11 * minute);
    await flushPromises();
    expect(wrapper.find('[data-testid="schedule-capsule-event-schedule-soon"]').exists()).toBe(
      false,
    );
    wrapper.unmount();
  });

  it('keeps equal starts and overlapping events instead of de-duplicating by title', async () => {
    setRows([
      row({
        id: 'a',
        title: 'Joint session',
        start: now - 10 * minute,
        end: now + 50 * minute,
        conflict: true,
      }),
      row({
        id: 'b',
        title: 'Joint session',
        start: now - 5 * minute,
        end: now + 40 * minute,
        conflict: true,
      }),
      row({ id: 'c', title: 'Joint session', start: now + 2 * hour, end: now + 3 * hour }),
      row({ id: 'd', title: 'Joint session', start: now + 2 * hour, end: now + 3 * hour }),
    ]);
    const wrapper = mountPreview();
    await flushPromises();

    const progress = wrapper.get('[data-testid="schedule-capsule-group-in-progress"]');
    expect(progress.findAll('button')).toHaveLength(2);
    expect(
      progress
        .findAll('[data-testid="schedule-capsule-meta"]')
        .map((meta) => meta.attributes('aria-label')),
    ).toContain('Overlaps');
    const upcoming = wrapper.get('[data-testid="schedule-capsule-group-upcoming"]');
    expect(upcoming.findAll('button')).toHaveLength(2);
    expect(upcoming.findAll('button').map((button) => button.attributes('data-testid'))).toEqual([
      'schedule-capsule-event-schedule-c',
      'schedule-capsule-event-schedule-d',
    ]);
    wrapper.unmount();
  });

  it('shows every loaded upcoming row without a display limit', async () => {
    setRows(
      Array.from({ length: 9 }, (_, index) =>
        row({
          id: `item-${index}`,
          title: `Item ${index}`,
          start: now + (index + 1) * 15 * minute,
          end: now + (index + 2) * 15 * minute,
        }),
      ),
    );
    const wrapper = mountPreview();
    await flushPromises();

    expect(
      wrapper.get('[data-testid="schedule-capsule-group-upcoming"]').findAll('button'),
    ).toHaveLength(9);
    expect(wrapper.text()).not.toContain('more');
    wrapper.unmount();
  });

  it('never fabricates a duration for point markers and drops terminal task occurrences', async () => {
    setRows([
      row({
        id: 'task-at',
        title: 'Submit report',
        start: now + 90 * minute,
        source: 'task',
        status: 'Pending',
      }),
      row({ id: 'routine-marker', title: 'Stand up', start: now + 2 * hour, source: 'routine' }),
      row({
        id: 'task-done',
        title: 'Done task',
        start: now + 3 * hour,
        source: 'task',
        status: 'Completed',
      }),
      row({
        id: 'task-skipped',
        title: 'Skipped task',
        start: now + 4 * hour,
        source: 'task',
        status: 'Skipped',
      }),
      row({
        id: 'task-missed',
        title: 'Missed task',
        start: now + 5 * hour,
        source: 'task',
        status: 'Missed',
      }),
    ]);
    const wrapper = mountPreview();
    await flushPromises();

    const at = wrapper.get('[data-testid="schedule-capsule-event-task-task-at"]');
    expect(at.find('[data-testid="schedule-capsule-time"]').text()).toBe('13:30');
    expect(at.text()).not.toContain('–');
    expect(
      wrapper.get('[data-testid="schedule-capsule-event-routine-routine-marker"]').exists(),
    ).toBe(true);
    expect(wrapper.find('[data-testid="schedule-capsule-event-task-task-done"]').exists()).toBe(
      false,
    );
    expect(wrapper.find('[data-testid="schedule-capsule-event-task-task-skipped"]').exists()).toBe(
      false,
    );
    expect(wrapper.find('[data-testid="schedule-capsule-event-task-task-missed"]').exists()).toBe(
      false,
    );
    wrapper.unmount();
  });

  it('keeps cross-midnight intervals and labels yesterday/tomorrow day parts', async () => {
    setRows([
      row({
        id: 'overnight',
        title: 'Overnight deployment',
        start: Date.UTC(2026, 11, 2, 23),
        end: Date.UTC(2026, 11, 3, 13),
      }),
      row({
        id: 'late',
        title: 'Late review',
        start: Date.UTC(2026, 11, 3, 23),
        end: Date.UTC(2026, 11, 4, 2),
      }),
      row({
        id: 'multi',
        title: 'Multi-day offsite',
        start: yesterday,
        end: tomorrow,
        allDay: true,
      }),
    ]);
    const wrapper = mountPreview();
    await flushPromises();

    const overnight = wrapper.get('[data-testid="schedule-capsule-event-schedule-overnight"]');
    const overnightTime = overnight.get('[data-testid="schedule-capsule-time"]');
    expect(overnightTime.text()).toContain('12/02 23:00');
    expect(overnightTime.text()).toContain('13:00');
    expect(overnightTime.attributes('aria-label')).toBe('Yesterday 23:00 13:00');
    const late = wrapper.get('[data-testid="schedule-capsule-event-schedule-late"]');
    const lateTime = late.get('[data-testid="schedule-capsule-time"]');
    expect(lateTime.text()).toContain('23:00');
    expect(lateTime.text()).toContain('12/04 02:00');
    expect(lateTime.attributes('aria-label')).toBe('23:00 Tomorrow 02:00');
    expect(wrapper.get('[data-testid="schedule-capsule-event-schedule-multi"]').exists()).toBe(
      true,
    );
    wrapper.unmount();
  });

  it('supports an all-day-only day without requiring a current timed event', async () => {
    setRows([
      row({ id: 'goal-start', title: 'Kickoff', start: today, allDay: true, source: 'goal' }),
      row({ id: 'goal-target', title: 'Milestone', start: today, allDay: true, source: 'goal' }),
    ]);
    const wrapper = mountPreview();
    await flushPromises();

    const allDay = wrapper.get('[data-testid="schedule-capsule-group-all-day"]');
    expect(allDay.findAll('button')).toHaveLength(2);
    expect(wrapper.find('[data-testid="schedule-capsule-group-in-progress"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="schedule-capsule-group-upcoming"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="schedule-capsule-empty"]').exists()).toBe(false);
    // All-day rows show no time element; the group header carries the label.
    expect(allDay.find('[data-testid="schedule-capsule-time"]').exists()).toBe(false);
    expect(
      allDay
        .findAll('[data-testid="schedule-capsule-meta"]')
        .map((meta) => meta.attributes('aria-label')),
    ).toEqual(['Goal', 'Goal']);
    expect(allDay.get('p').attributes('aria-label')).toBe('All day 2');
    wrapper.unmount();
  });

  it('shows a successful empty state when every loaded item has elapsed', async () => {
    setRows([row({ id: 'ended', title: 'Finished', start: now - 2 * hour, end: now - hour })]);
    const wrapper = mountPreview();
    await flushPromises();

    const empty = wrapper.get('[data-testid="schedule-capsule-empty"]');
    expect(empty.text()).toBe('Nothing left on today’s schedule');
    expect(wrapper.find('[data-testid="schedule-capsule-loading"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it('keeps the loading skeleton until the owner read settles', async () => {
    let finish!: () => void;
    isLoading.value = true;
    ensureTodayLoaded.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        finish = () => {
          hasLoaded.value = true;
          isLoading.value = false;
          resolve();
        };
      }),
    );
    const wrapper = mountPreview();
    await wrapper.vm.$nextTick();

    const loading = wrapper.get('[data-testid="schedule-capsule-loading"]');
    expect(loading.attributes('aria-busy')).toBe('true');
    expect(loading.findAll('.animate-pulse')).toHaveLength(4);
    expect(wrapper.find('[data-testid="schedule-capsule-empty"]').exists()).toBe(false);
    expect(wrapper.find('[data-capsule-preview-summary]').exists()).toBe(false);

    finish();
    await flushPromises();
    expect(wrapper.find('[data-testid="schedule-capsule-loading"]').exists()).toBe(false);
    expect(wrapper.get('[data-testid="schedule-capsule-empty"]').text()).toBe(
      'Nothing left on today’s schedule',
    );
    wrapper.unmount();
  });

  it('emits the owner event on row selection', async () => {
    const target = row({ id: 'pick', title: 'Pick me', start: now + hour, end: now + 2 * hour });
    setRows([target]);
    const wrapper = mountPreview();
    await flushPromises();

    await wrapper.get('[data-testid="schedule-capsule-event-schedule-pick"]').trigger('click');
    expect(wrapper.emitted('select')).toEqual([[target.event]]);
    wrapper.unmount();
  });

  it('shows info states for no identity and denied access instead of an empty result', async () => {
    ensureTodayLoaded.mockImplementation(async () => undefined);
    noIdentity.value = true;
    const anonymous = mountPreview();
    await flushPromises();
    expect(anonymous.get('[data-testid="schedule-capsule-no-identity"]').text()).toBe(
      'Sign in to view your schedule',
    );
    expect(anonymous.find('[data-testid="schedule-capsule-empty"]').exists()).toBe(false);
    anonymous.unmount();

    noIdentity.value = false;
    accessDenied.value = true;
    const denied = mountPreview();
    await flushPromises();
    expect(denied.get('[data-testid="schedule-capsule-access-denied"]').text()).toBe(
      'No permission to view this schedule',
    );
    expect(denied.find('[data-testid="schedule-capsule-empty"]').exists()).toBe(false);
    denied.unmount();
  });

  it('shows an unavailable error with retry when the first read fails without cache', async () => {
    ensureTodayLoaded.mockImplementation(async () => undefined);
    hasReadError.value = true;
    const wrapper = mountPreview();
    await flushPromises();

    expect(wrapper.get('[data-testid="schedule-capsule-unavailable"]').text()).toContain(
      'Schedule is unavailable',
    );
    expect(wrapper.find('[data-capsule-preview-summary]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="schedule-capsule-empty"]').exists()).toBe(false);
    await wrapper.get('[data-testid="schedule-capsule-retry"]').trigger('click');
    await flushPromises();
    expect(retryCurrentRange).toHaveBeenCalledTimes(1);
    wrapper.unmount();
  });

  it('keeps cached rows visible and offers retry when a refresh fails', async () => {
    setRows([row({ id: 'keep', title: 'Keep me', start: now + hour, end: now + 2 * hour })]);
    hasLoaded.value = true;
    hasReadError.value = true;
    const wrapper = mountPreview();
    await flushPromises();

    expect(wrapper.get('[data-testid="schedule-capsule-group-upcoming"]').text()).toContain(
      'Keep me',
    );
    expect(wrapper.get('[data-testid="schedule-capsule-refresh-error"]').text()).toContain(
      'Update failed',
    );
    await wrapper.get('[data-testid="schedule-capsule-retry"]').trigger('click');
    await flushPromises();
    expect(retryCurrentRange).toHaveBeenCalledTimes(1);
    wrapper.unmount();
  });

  it('marks partial source failures without hiding available rows', async () => {
    setRows([row({ id: 'available', title: 'Available', start: now + hour, end: now + 2 * hour })]);
    hasLoaded.value = true;
    hasReadError.value = true;
    partialFailure.value = true;
    const wrapper = mountPreview();
    await flushPromises();

    expect(wrapper.get('[data-testid="schedule-capsule-partial-error"]').text()).toContain(
      'Some sources didn’t update',
    );
    expect(wrapper.find('[data-testid="schedule-capsule-refresh-error"]').exists()).toBe(false);
    expect(wrapper.get('[data-testid="schedule-capsule-group-upcoming"]').text()).toContain(
      'Available',
    );
    wrapper.unmount();
  });

  it('does not turn a failed empty read into the successful empty state', async () => {
    hasLoaded.value = true;
    hasReadError.value = true;
    partialFailure.value = true;
    const wrapper = mountPreview();
    await flushPromises();

    expect(wrapper.find('[data-testid="schedule-capsule-empty"]').exists()).toBe(false);
    expect(wrapper.get('[data-testid="schedule-capsule-partial-error"]').exists()).toBe(true);
    wrapper.unmount();
  });

  it('separates refreshing from the initial skeleton', async () => {
    setRows([row({ id: 'cached', title: 'Cached row', start: now + hour, end: now + 2 * hour })]);
    hasLoaded.value = true;
    isRefreshing.value = true;
    isLoading.value = true;
    const wrapper = mountPreview();
    await flushPromises();

    expect(wrapper.find('[data-testid="schedule-capsule-loading"]').exists()).toBe(false);
    expect(wrapper.get('[data-testid="schedule-capsule-refreshing"]').text()).toBe('Updating…');
    expect(wrapper.get('[data-testid="schedule-capsule-group-upcoming"]').text()).toContain(
      'Cached row',
    );
    wrapper.unmount();
  });

  it('surfaces the source-limit notice without claiming a complete result', async () => {
    hasLoaded.value = true;
    sourceLimitReached.value = true;
    const wrapper = mountPreview();
    await flushPromises();

    expect(wrapper.get('[data-testid="schedule-capsule-limit"]').text()).toBe(
      'Some sources may be incomplete',
    );
    expect(wrapper.find('[data-testid="schedule-capsule-empty"]').exists()).toBe(false);
    wrapper.unmount();
  });
});
