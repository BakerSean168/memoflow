import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDefaultUserPreferenceProfile } from '@memoflow/setting-contracts';
import {
  getProductTime,
  productTimeRevision,
  setProductTimePreferences,
} from '@schedule-ui-test-host/shared/utils/product-time';
import type { ScheduleTimePort } from '../schedule-ui-host';
import {
  calendarEventSourceLabel,
  formatCapsuleTime,
  formatScheduleCapsuleLabel,
  resolveScheduleCapsule,
  type CalendarEventItem,
} from './useCalendarView';

function event(
  partial: Partial<CalendarEventItem> &
    Pick<CalendarEventItem, 'id' | 'title' | 'startTime' | 'endTime'>,
): CalendarEventItem {
  return {
    displayMode: 'timed',
    source: 'schedule',
    originalId: partial.id,
    ...partial,
  };
}

describe('schedule capsule helpers (V2 §2 / §6.3)', () => {
  const scheduleTime: ScheduleTimePort = { getProductTime, productTimeRevision };
  beforeEach(() => {
    const profile = createDefaultUserPreferenceProfile();
    setProductTimePreferences({
      ...profile,
      regional: { ...profile.regional, timeZone: 'UTC' },
    });
  });
  afterEach(() => setProductTimePreferences(createDefaultUserPreferenceProfile()));
  const now = Date.UTC(2026, 6, 13, 12, 0, 0, 0);

  it('prefers an in-progress timed event as current', () => {
    const current = event({
      id: 'c1',
      title: 'Deep Work',
      startTime: now - 30 * 60_000,
      endTime: now + 30 * 60_000,
    });
    const next = event({
      id: 'n1',
      title: 'Standup',
      startTime: now + 60 * 60_000,
      endTime: now + 90 * 60_000,
    });
    const snap = resolveScheduleCapsule([next, current], now, scheduleTime);
    expect(snap.kind).toBe('current');
    expect(snap.event?.id).toBe('c1');
  });

  it('falls back to the next upcoming timed event', () => {
    const next = event({
      id: 'n1',
      title: 'Standup',
      startTime: now + 25 * 60_000,
      endTime: now + 55 * 60_000,
    });
    const snap = resolveScheduleCapsule([next], now, scheduleTime);
    expect(snap.kind).toBe('upcoming');
    expect(snap.minutesUntilStart).toBe(25);
  });

  it('delegates capsule source copy to the Schedule presentation authority', () => {
    const t = (key: string) => key;
    expect(calendarEventSourceLabel('schedule', t)).toBe('schedule.source.schedule');
    expect(calendarEventSourceLabel('task', t)).toBe('schedule.source.task');
    expect(calendarEventSourceLabel('goal', t)).toBe('schedule.source.goal');
    expect(calendarEventSourceLabel('routine', t)).toBe('schedule.source.routine');
  });

  it('formats capsule labels for current and upcoming', () => {
    const t = (key: string, params?: Record<string, unknown>) =>
      `${key}:${JSON.stringify(params ?? {})}`;

    const currentSnap = resolveScheduleCapsule(
      [
        event({
          id: 'c1',
          title: 'Deep Work',
          startTime: now - 10 * 60_000,
          endTime: now + 50 * 60_000,
        }),
      ],
      now,
      scheduleTime,
    );
    const currentLabel = formatScheduleCapsuleLabel(currentSnap, t, scheduleTime);
    expect(currentLabel).toContain('shell.schedule.current');
    expect(currentLabel).toContain('Deep Work');

    const upcomingSnap = resolveScheduleCapsule(
      [
        event({
          id: 'n1',
          title: 'Standup',
          startTime: now + 30 * 60_000,
          endTime: now + 60 * 60_000,
        }),
      ],
      now,
      scheduleTime,
    );
    const upcomingLabel = formatScheduleCapsuleLabel(upcomingSnap, t, scheduleTime);
    expect(upcomingLabel).toContain('shell.schedule.upcoming');
    expect(upcomingLabel).toContain('30');
  });

  it('formats capsule time in the session timezone across spring-forward', () => {
    const profile = createDefaultUserPreferenceProfile();
    setProductTimePreferences({
      ...profile,
      regional: { ...profile.regional, timeZone: 'America/New_York' },
    });

    expect(formatCapsuleTime(Date.parse('2026-03-08T13:05:00.000Z'), scheduleTime)).toBe('09:05');
  });

  it('formats session HH:mm without host timezone drift', () => {
    const ms = Date.UTC(2026, 6, 13, 9, 5, 0, 0);
    expect(formatCapsuleTime(ms, scheduleTime)).toBe('09:05');
  });
});
