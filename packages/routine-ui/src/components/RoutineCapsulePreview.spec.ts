/** @vitest-environment jsdom */
import { flushPromises, mount } from '@vue/test-utils';
import { createI18n } from 'vue-i18n';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ROUTINE_SERVICE_KEY } from '@routine-ui-test-host/di/keys';
import {
  createTestServerStateRuntime,
  SERVER_STATE_IDENTITY_SCOPE_KEY,
  SERVER_STATE_RUNTIME_KEY,
} from '@routine-ui-test-host/platform/server-state';
import { ROUTINE_UPCOMING_STALE_TIME_MS } from '@routine-ui-test-host/platform/server-state/query-policy';
import { isRoutinePending } from '../composables/routinePending';
import RoutineCapsulePreview from './RoutineCapsulePreview.vue';

const getUpcomingOccurrences = vi.fn();
const setTemporaryOverride = vi.fn();

const i18n = createI18n({
  legacy: false,
  locale: 'en-US',
  messages: {
    'en-US': {
      common: { retry: 'Retry' },
      routine: {
        title: 'Routine',
        home: {
          title: 'Next up',
          empty: 'Nothing else today',
          viewAll: 'View all',
          everyMinutes: 'Every {minutes} min',
          awaitingCompletion: 'Pending',
          overdue: 'Overdue',
          due: 'Due',
          localRuntime: 'Desktop timer',
        },
        card: { snooze30: 'Snooze 30m' },
        capsule: {
          today: 'Today',
          pending: 'Pending',
          expired: 'Due',
          upcoming: 'Upcoming',
          pendingCount: '{count} pending',
          next: 'Next',
        },
      },
    },
  },
});

let runtime: ReturnType<typeof createTestServerStateRuntime>;

function mountPreview() {
  return mount(RoutineCapsulePreview, {
    global: {
      plugins: [i18n],
      provide: {
        [ROUTINE_SERVICE_KEY as symbol]: {
          getUpcomingOccurrences,
          setTemporaryOverride,
        },
        [SERVER_STATE_RUNTIME_KEY as symbol]: runtime,
        [SERVER_STATE_IDENTITY_SCOPE_KEY as symbol]: () => 'identity-1',
      },
    },
  });
}

describe('RoutineCapsulePreview quick workspace', () => {
  beforeEach(() => {
    runtime = createTestServerStateRuntime();
  });

  afterEach(() => {
    runtime.dispose();
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it('shares pending mounts and reuses the owner snapshot until its stale window expires', async () => {
    vi.useFakeTimers();
    const now = new Date('2026-09-28T09:00:00Z');
    vi.setSystemTime(now);
    let release!: () => void;
    getUpcomingOccurrences
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            release = () => resolve({ ok: true, data: { occurrences: [] } });
          }),
      )
      .mockResolvedValue({ ok: true, data: { occurrences: [] } });
    const first = mountPreview();
    const second = mountPreview();
    expect(getUpcomingOccurrences).toHaveBeenCalledTimes(1);
    release();
    await flushPromises();
    first.unmount();
    second.unmount();
    vi.setSystemTime(now.getTime() + ROUTINE_UPCOMING_STALE_TIME_MS - 1);
    const fresh = mountPreview();
    await flushPromises();
    expect(getUpcomingOccurrences).toHaveBeenCalledTimes(1);
    fresh.unmount();
    vi.setSystemTime(now.getTime() + ROUTINE_UPCOMING_STALE_TIME_MS);
    const stale = mountPreview();
    await flushPromises();
    expect(getUpcomingOccurrences).toHaveBeenCalledTimes(2);
    stale.unmount();
  });

  it('shows owner-projected upcoming routine occurrences instead of configuration counts', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-28T09:00:00Z'));
    getUpcomingOccurrences.mockResolvedValue({
      ok: true,
      data: {
        occurrences: [
          {
            identityId: 'identity-1',
            routineId: 'routine-1',
            occurrenceKey: 'routine-1:2026-09-28T10:00',
            title: 'Stand and move',
            description: 'Walk for two minutes',
            occurrenceAt: Date.parse('2026-09-28T10:00:00Z'),
            endAt: null,
            revision: 1,
            editable: false,
          },
        ],
      },
    });

    const wrapper = mountPreview();
    await flushPromises();

    expect(getUpcomingOccurrences).toHaveBeenCalled();
    expect(wrapper.get('[data-testid="routine-capsule-occurrence"]').text()).toContain(
      'Stand and move',
    );
    expect(wrapper.text()).not.toContain('Walk for two minutes');
    expect(wrapper.text()).not.toContain('已载入');
    expect(wrapper.find('[data-capsule-preview-summary]').exists()).toBe(false);
    expect(wrapper.text()).not.toContain('Profile');

    await wrapper.get('[data-testid="routine-capsule-open-routine-1"]').trigger('click');
    expect(wrapper.emitted('select')).toEqual([['routine-1']]);
    wrapper.unmount();

    const reopened = mountPreview();
    await flushPromises();
    expect(getUpcomingOccurrences).toHaveBeenCalledTimes(1);
    reopened.unmount();
  });

  it('requests interval summaries and retains an overdue unresolved Elapsed row', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-28T09:00:00Z'));
    getUpcomingOccurrences.mockResolvedValue({
      ok: true,
      data: {
        occurrences: [
          {
            identityId: 'identity-1',
            routineId: 'elapsed',
            occurrenceKey: 'elapsed:1',
            title: 'Every minute',
            description: null,
            occurrenceAt: Date.parse('2026-09-28T08:59:00Z'),
            intervalMs: 60_000,
            timingStatus: 'awaiting-completion',
            endAt: null,
            revision: 1,
            editable: false,
          },
        ],
      },
    });
    const wrapper = mountPreview();
    await flushPromises();
    expect(getUpcomingOccurrences).toHaveBeenCalledWith(
      expect.objectContaining({ includeElapsed: true }),
    );
    expect(wrapper.findAll('[data-testid="routine-capsule-occurrence"]')).toHaveLength(1);
    expect(wrapper.text()).toContain('Every minute');
    expect(wrapper.find('[aria-label="Every 1 min"]').exists()).toBe(true);
    // Simplified rows drop the left Pending marker (only overdue keeps an
    // alert icon); the interval row shows Pending on the right clock badge
    // and the pending group header carries the count.
    expect(
      wrapper.find('[data-testid="routine-capsule-open-elapsed"] [aria-label="Pending"]').exists(),
    ).toBe(false);
    expect(
      wrapper
        .find(
          '[data-testid="routine-capsule-occurrence"] .routine-capsule-meta [aria-label="Pending"]',
        )
        .exists(),
    ).toBe(true);
    expect(wrapper.find('[aria-label="Pending 1"]').exists()).toBe(true);
    // Header is title-only now: the pending count moved to the capsule badge.
    expect(wrapper.find('[data-testid="routine-capsule-pending"]').exists()).toBe(false);
    expect(wrapper.find('[data-capsule-preview-summary]').exists()).toBe(false);
    wrapper.unmount();
  });

  it('keeps an overdue reminder pending without presenting the Routine as expired', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-28T09:00:00Z'));
    getUpcomingOccurrences.mockResolvedValue({
      ok: true,
      data: {
        occurrences: [
          {
            identityId: 'identity-1',
            routineId: 'wall-overdue',
            occurrenceKey: 'routine:wall-overdue:oc:1',
            title: 'Morning walk',
            description: null,
            occurrenceAt: Date.parse('2026-09-28T08:30:00Z'),
            timingStatus: 'overdue',
            endAt: null,
            revision: 1,
            editable: false,
          },
          {
            identityId: 'identity-1',
            routineId: 'wall-future',
            occurrenceKey: 'routine:wall-future:oc:2',
            title: 'Lunch',
            description: null,
            occurrenceAt: Date.parse('2026-09-28T12:00:00Z'),
            timingStatus: 'scheduled',
            endAt: null,
            revision: 1,
            editable: false,
          },
        ],
      },
    });
    const wrapper = mountPreview();
    await flushPromises();

    expect(wrapper.findAll('[data-testid="routine-capsule-occurrence"]')).toHaveLength(2);
    expect(wrapper.text()).toContain('Morning walk');
    expect(wrapper.find('[aria-label="Overdue"]').exists()).toBe(true);
    expect(wrapper.find('[aria-label="Pending 1"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="routine-capsule-group-expired"]').exists()).toBe(false);
    expect(wrapper.text()).toContain('Lunch');
    expect(wrapper.find('[data-capsule-preview-summary]').exists()).toBe(false);
    wrapper.unmount();
  });

  it('shares one pending projection between badge count and panel grouping', () => {
    // useRoutinePendingCount and this panel both filter through
    // isRoutinePending; pin the status set so they cannot drift apart.
    for (const timingStatus of ['awaiting-completion', 'overdue', 'due'] as const) {
      expect(isRoutinePending({ timingStatus })).toBe(true);
    }
    for (const timingStatus of ['scheduled', 'local-runtime'] as const) {
      expect(isRoutinePending({ timingStatus })).toBe(false);
    }
    expect(isRoutinePending({ timingStatus: undefined })).toBe(false);
  });

  it('counts due interval reminders as pending and keeps local runtime rows upcoming', async () => {
    vi.useFakeTimers();
    const now = Date.parse('2026-09-28T09:00:00Z');
    vi.setSystemTime(now);
    getUpcomingOccurrences.mockResolvedValue({
      ok: true,
      data: {
        occurrences: ['due', 'local-runtime'].map((timingStatus, index) => ({
          identityId: 'identity-1',
          routineId: `interval-${index}`,
          occurrenceKey: `interval-${index}:1`,
          title: index === 0 ? 'Stand and move' : '20-20-20',
          description: null,
          occurrenceAt: now - 60_000,
          intervalMs: 50 * 60_000,
          timingStatus,
          endAt: null,
          revision: 1,
          editable: false,
        })),
      },
    });
    const wrapper = mountPreview();
    await flushPromises();
    const pending = wrapper.find('[data-testid="routine-capsule-group-pending"]');
    expect(pending.find('[aria-label="Pending 1"]').exists()).toBe(true);
    expect(pending.text()).toContain('Stand and move');
    expect(wrapper.find('[data-testid="routine-capsule-group-upcoming"]').text()).toContain(
      '20-20-20',
    );
    expect(wrapper.find('[data-testid="routine-capsule-group-expired"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it('shows pending status or next trigger time on the right clock badge for interval rows', async () => {
    vi.useFakeTimers();
    const now = Date.parse('2026-09-28T09:00:00Z');
    const nextAt = Date.parse('2026-09-28T09:50:00Z');
    vi.setSystemTime(now);
    getUpcomingOccurrences.mockResolvedValue({
      ok: true,
      data: {
        occurrences: [
          {
            identityId: 'identity-1',
            routineId: 'interval-pending',
            occurrenceKey: 'interval-pending:1',
            title: '20-20-20',
            description: null,
            occurrenceAt: now - 60_000,
            intervalMs: 50 * 60_000,
            timingStatus: 'awaiting-completion',
            endAt: null,
            revision: 1,
            editable: false,
          },
          {
            identityId: 'identity-1',
            routineId: 'interval-scheduled',
            occurrenceKey: 'interval-scheduled:2',
            title: 'Stand and move',
            description: null,
            occurrenceAt: nextAt,
            intervalMs: 50 * 60_000,
            timingStatus: 'scheduled',
            endAt: null,
            revision: 1,
            editable: false,
          },
        ],
      },
    });
    const wrapper = mountPreview();
    await flushPromises();

    const pendingRow = wrapper.find('[data-testid="routine-capsule-group-pending"]');
    expect(pendingRow.find('[aria-label="Every 50 min"]').exists()).toBe(true);
    expect(pendingRow.find('.routine-capsule-meta [aria-label="Pending"]').exists()).toBe(true);

    const upcomingRow = wrapper.find('[data-testid="routine-capsule-group-upcoming"]');
    expect(upcomingRow.find('[aria-label="Every 50 min"]').exists()).toBe(true);
    const clockMeta = upcomingRow.findAll('.routine-capsule-meta > span')[1];
    expect(clockMeta?.text()).toMatch(/^\d{2}:\d{2}$/);
    wrapper.unmount();
  });

  it('snoozes a Routine directly for 30 minutes and refreshes the quick workspace', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-28T09:00:00Z'));
    getUpcomingOccurrences.mockResolvedValue({
      ok: true,
      data: {
        occurrences: [
          {
            identityId: 'identity-1',
            routineId: 'routine-1',
            occurrenceKey: 'routine-1:2026-09-28T10:00',
            title: 'Stand and move',
            description: null,
            occurrenceAt: Date.parse('2026-09-28T10:00:00Z'),
            endAt: null,
            revision: 1,
            editable: false,
          },
        ],
      },
    });
    setTemporaryOverride.mockResolvedValue({ ok: true, data: {} });

    const wrapper = mountPreview();
    await flushPromises();
    const menu = wrapper.getComponent({ name: 'SnoozeMenu' });
    expect(menu.element.parentElement?.classList.contains('routine-capsule-actions')).toBe(true);
    menu.vm.$emit('snooze', 30 * 60_000);
    await flushPromises();

    // Bound to the 10:00 occurrence and delayed 30 minutes past its due time,
    // even though it was snoozed before materializing.
    const expectedUntil = Date.parse('2026-09-28T10:30:00Z');
    expect(setTemporaryOverride).toHaveBeenCalledWith(
      'routine-1',
      expect.objectContaining({
        snoozeUntil: expectedUntil,
        snoozeOccurrence: {
          occurrenceKey: 'routine-1:2026-09-28T10:00',
          dueAt: Date.parse('2026-09-28T10:00:00Z'),
        },
        expiresAt: expectedUntil,
        source: 'user',
      }),
    );
    expect(getUpcomingOccurrences).toHaveBeenCalledTimes(2);
    wrapper.unmount();
  });

  it('shows the new owner projection after another surface commits a Routine mutation', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-28T09:00:00Z'));
    getUpcomingOccurrences
      .mockResolvedValueOnce({
        ok: true,
        data: {
          occurrences: [
            {
              identityId: 'identity-1',
              routineId: 'routine-1',
              occurrenceKey: 'routine-1:old',
              title: 'Wind down 23:50',
              description: null,
              occurrenceAt: Date.parse('2026-09-28T10:00:00Z'),
              endAt: null,
              revision: 1,
              editable: false,
            },
          ],
        },
      })
      .mockResolvedValueOnce({
        ok: true,
        data: {
          occurrences: [
            {
              identityId: 'identity-1',
              routineId: 'routine-1',
              occurrenceKey: 'routine-1:new',
              title: 'Wind down 23:30',
              description: null,
              occurrenceAt: Date.parse('2026-09-28T10:00:00Z'),
              endAt: null,
              revision: 2,
              editable: false,
            },
          ],
        },
      });

    const wrapper = mountPreview();
    await flushPromises();
    expect(wrapper.text()).toContain('Wind down 23:50');

    await runtime.dispatcher.invalidate({
      target: 'routine-upcoming',
      identityScope: 'identity-1',
      source: 'mutation',
    });
    await flushPromises();

    expect(wrapper.text()).toContain('Wind down 23:30');
    expect(wrapper.text()).not.toContain('Wind down 23:50');
    expect(getUpcomingOccurrences).toHaveBeenCalledTimes(2);
    wrapper.unmount();
  });

  it('keeps the loaded rows visible and surfaces the failure when a background refresh fails', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-28T09:00:00Z'));
    getUpcomingOccurrences
      .mockResolvedValueOnce({
        ok: true,
        data: {
          occurrences: [
            {
              identityId: 'identity-1',
              routineId: 'routine-1',
              occurrenceKey: 'routine-1:kept',
              title: 'Keep me',
              description: null,
              occurrenceAt: Date.parse('2026-09-28T10:00:00Z'),
              endAt: null,
              revision: 1,
              editable: false,
            },
          ],
        },
      })
      .mockRejectedValueOnce(new Error('offline'));

    const wrapper = mountPreview();
    await flushPromises();
    expect(wrapper.text()).toContain('Keep me');

    await runtime.dispatcher.invalidate({
      target: 'routine-upcoming',
      identityScope: 'identity-1',
      source: 'powersync',
    });
    await flushPromises();

    expect(wrapper.text()).toContain('Keep me');
    expect(wrapper.get('[role="alert"]').text()).toContain('更新失败');
    wrapper.unmount();
  });
});
