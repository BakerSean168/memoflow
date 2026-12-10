/** @vitest-environment happy-dom */
import { defineComponent, h, ref } from 'vue';
import { mount } from '@vue/test-utils';
import { createI18n } from 'vue-i18n';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ok } from '@memoflow/transport-contracts/result';
import { createTestPinia } from '@memoflow/test-utils';
import { SCHEDULE_SERVICE_KEY } from '@schedule-ui-test-host/di/keys';
import {
  createTestServerStateRuntime,
  SERVER_STATE_IDENTITY_SCOPE_KEY,
  SERVER_STATE_RUNTIME_KEY,
  type ServerStateRuntime,
} from '@schedule-ui-test-host/platform/server-state/index.ts';
import { SCHEDULE_CALENDAR_STALE_TIME_MS } from '@schedule-ui-test-host/platform/server-state/query-policy';
import { useSchedule } from './useSchedule';

const i18n = createI18n({
  legacy: false,
  locale: 'en-US',
  messages: {
    'en-US': {
      schedule: { error: { loadCalendarEntriesFailed: 'Failed to load schedules' } },
    },
  },
});

function scheduleEntry() {
  return {
    id: 'schedule-1',
    identityId: 'identity-1',
    title: 'Cached schedule',
    description: null,
    range: {
      kind: 'Timed',
      start: Date.UTC(2026, 8, 28, 10, 0),
      end: Date.UTC(2026, 8, 28, 11, 0),
    },
    priority: 0,
    status: 'Active',
    version: 1,
    createdAt: Date.UTC(2026, 8, 1),
    updatedAt: Date.UTC(2026, 8, 1),
  };
}

function mountSchedule(
  runtime: ServerStateRuntime,
  pinia: ReturnType<typeof createTestPinia>,
  service: { getSchedulesByAccount: ReturnType<typeof vi.fn> },
  resolveIdentityScope: () => string = () => 'identity-1',
) {
  let api!: ReturnType<typeof useSchedule>;
  const Host = defineComponent({
    setup() {
      api = useSchedule();
      return () => h('div');
    },
  });

  const wrapper = mount(Host, {
    global: {
      plugins: [pinia, i18n],
      provide: {
        [SCHEDULE_SERVICE_KEY as symbol]: service,
        [SERVER_STATE_RUNTIME_KEY as symbol]: runtime,
        [SERVER_STATE_IDENTITY_SCOPE_KEY as symbol]: resolveIdentityScope,
      },
    },
  });
  return { wrapper, api };
}

describe('useScheduleCalendar shared owner cache', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('shares pending owner reads across windows and expires at the owner policy boundary', async () => {
    const now = 1_800_000_000_000;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    const runtime = createTestServerStateRuntime();
    const pinia = createTestPinia();
    let release!: () => void;
    const service = {
      getSchedulesByAccount: vi
        .fn()
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              release = () => resolve(ok([scheduleEntry()]));
            }),
        )
        .mockResolvedValue(ok([scheduleEntry()])),
    };
    const first = mountSchedule(runtime, pinia, service);
    const second = mountSchedule(runtime, pinia, service);
    const start = Date.UTC(2026, 8, 28);
    const end = Date.UTC(2026, 8, 29);
    try {
      const reads = [
        first.api.fetchCalendarEntries(start, end),
        second.api.fetchCalendarEntries(end, end + 86_400_000),
      ];
      expect(service.getSchedulesByAccount).toHaveBeenCalledTimes(1);
      release();
      const [today, tomorrow] = await Promise.all(reads);
      expect(today).toHaveLength(1);
      expect(tomorrow).toEqual([]);
      clock.mockReturnValue(now + SCHEDULE_CALENDAR_STALE_TIME_MS - 1);
      await second.api.fetchCalendarEntries(start, end);
      expect(service.getSchedulesByAccount).toHaveBeenCalledTimes(1);
      clock.mockReturnValue(now + SCHEDULE_CALENDAR_STALE_TIME_MS);
      await second.api.fetchCalendarEntries(start, end);
      expect(service.getSchedulesByAccount).toHaveBeenCalledTimes(2);
    } finally {
      first.wrapper.unmount();
      second.wrapper.unmount();
      runtime.dispose();
      clock.mockRestore();
    }
  });

  it('keeps a wide window in the shared store after a narrower window fetch', async () => {
    const runtime = createTestServerStateRuntime();
    const pinia = createTestPinia();
    const mondayEntry = { ...scheduleEntry(), id: 'schedule-monday', title: 'Monday schedule' };
    const thursdayEntry = {
      ...scheduleEntry(),
      id: 'schedule-thursday',
      title: 'Thursday schedule',
      range: {
        kind: 'Timed',
        start: Date.UTC(2026, 9, 1, 10, 0),
        end: Date.UTC(2026, 9, 1, 11, 0),
      },
    };
    const service = {
      getSchedulesByAccount: vi.fn().mockResolvedValue(ok([mondayEntry, thursdayEntry])),
    };
    const { wrapper, api } = mountSchedule(runtime, pinia, service);
    const weekStart = Date.UTC(2026, 8, 28);
    const weekEnd = Date.UTC(2026, 9, 5);
    const thursdayStart = Date.UTC(2026, 9, 1);
    const thursdayEnd = Date.UTC(2026, 9, 2);
    try {
      const week = await api.fetchCalendarEntries(weekStart, weekEnd);
      expect(week.map((entry) => entry.id)).toEqual(['schedule-monday', 'schedule-thursday']);
      expect(api.calendarEntries.value.map((entry) => entry.id)).toEqual([
        'schedule-monday',
        'schedule-thursday',
      ]);
      // The shell capsule's today-only read must not drop the week's facts.
      const thursdayOnly = await api.fetchCalendarEntries(thursdayStart, thursdayEnd);
      expect(thursdayOnly.map((entry) => entry.id)).toEqual(['schedule-thursday']);
      expect(api.calendarEntries.value.map((entry) => entry.id)).toEqual([
        'schedule-monday',
        'schedule-thursday',
      ]);
      expect(service.getSchedulesByAccount).toHaveBeenCalledTimes(1);
    } finally {
      wrapper.unmount();
      runtime.dispose();
    }
  });

  it('reuses the fresh account schedule read after the consumer is unmounted and remounted', async () => {
    const runtime = createTestServerStateRuntime();
    const pinia = createTestPinia();
    const service = {
      getSchedulesByAccount: vi.fn().mockResolvedValue(ok([scheduleEntry()])),
    };
    const start = Date.UTC(2026, 8, 28, 0, 0);
    const end = Date.UTC(2026, 8, 29, 0, 0);

    const first = mountSchedule(runtime, pinia, service);
    await first.api.fetchCalendarEntries(start, end);
    expect(service.getSchedulesByAccount).toHaveBeenCalledTimes(1);
    first.wrapper.unmount();

    const second = mountSchedule(runtime, pinia, service);
    await second.api.fetchCalendarEntries(start, end);
    expect(service.getSchedulesByAccount).toHaveBeenCalledTimes(1);
    expect(second.api.calendarEntries.value).toHaveLength(1);

    second.wrapper.unmount();
    runtime.dispose();
  });
  it('returns the update Result and delete boolean while patching owner facts and cache', async () => {
    const runtime = createTestServerStateRuntime();
    const updated = { ...scheduleEntry(), title: 'Updated', version: 2 };
    const service = {
      getSchedulesByAccount: vi.fn().mockResolvedValue(ok([scheduleEntry()])),
      updateSchedule: vi.fn().mockResolvedValue(ok(updated)),
      deleteSchedule: vi.fn().mockResolvedValue(ok(undefined)),
    };
    const { wrapper, api } = mountSchedule(runtime, createTestPinia(), service);
    const start = Date.UTC(2026, 8, 28);
    const end = Date.UTC(2026, 8, 29);
    await api.fetchCalendarEntries(start, end);
    expect(
      await api.updateCalendarEntry('schedule-1', { name: 'Updated', expectedVersion: 1 }),
    ).toEqual(ok(updated));
    expect(api.calendarEntries.value[0]?.version).toBe(2);
    expect(await api.deleteCalendarEntry('schedule-1', 2)).toBe(true);
    expect(service.deleteSchedule).toHaveBeenCalledWith('schedule-1', 2);
    await api.fetchCalendarEntries(start, end);
    expect(api.calendarEntries.value).toEqual([]);
    expect(service.getSchedulesByAccount).toHaveBeenCalledOnce();
    wrapper.unmount();
    runtime.dispose();
  });
  it('forces a canonical read after a stale conflict even while cached facts are fresh', async () => {
    const runtime = createTestServerStateRuntime();
    const service = {
      getSchedulesByAccount: vi
        .fn()
        .mockResolvedValueOnce(ok([scheduleEntry()]))
        .mockResolvedValueOnce(ok([{ ...scheduleEntry(), version: 2 }])),
    };
    const { wrapper, api } = mountSchedule(runtime, createTestPinia(), service);
    const start = Date.UTC(2026, 8, 28);
    const end = Date.UTC(2026, 8, 29);
    await api.fetchCalendarEntries(start, end);
    await api.fetchCalendarEntries(start, end, { force: true });
    expect(service.getSchedulesByAccount).toHaveBeenCalledTimes(2);
    expect(api.calendarEntries.value[0]?.version).toBe(2);
    wrapper.unmount();
    runtime.dispose();
  });

  it('ignores a late response from the previous identity scope', async () => {
    const runtime = createTestServerStateRuntime();
    const scope = ref('identity-1');
    let releaseStale!: () => void;
    const service = {
      getSchedulesByAccount: vi
        .fn()
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              releaseStale = () => resolve(ok([scheduleEntry()]));
            }),
        )
        .mockResolvedValueOnce(ok([{ ...scheduleEntry(), id: 'schedule-2', title: 'Identity 2' }])),
    };
    const { wrapper, api } = mountSchedule(runtime, createTestPinia(), service, () => scope.value);
    const start = Date.UTC(2026, 8, 28);
    const end = Date.UTC(2026, 8, 29);

    const staleRead = api.fetchCalendarEntries(start, end);
    scope.value = 'identity-2';
    const freshEntries = await api.fetchCalendarEntries(start, end);
    expect(freshEntries.map((entry) => entry.id)).toEqual(['schedule-2']);

    releaseStale();
    await expect(staleRead).resolves.toEqual([]);
    expect(api.calendarEntries.value.map((entry) => entry.id)).toEqual(['schedule-2']);
    wrapper.unmount();
    runtime.dispose();
  });
});
