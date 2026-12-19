import { createI18n } from 'vue-i18n';
import { describe, expect, it } from 'vitest';
import type { TaskOccurrenceClientDTO, TaskPlanClientDTO } from '@memoflow/task-contracts';
import enTask from '@task-ui-test-host/locales/en-US/task';
import { startOfDayMs } from '@task-ui-test-host/shared/utils/product-time';
import { createTaskUiHost } from '@task-ui-test-host/di/task-ui-host';
import {
  countOpenTaskOccurrences,
  getTaskOccurrenceDueAt,
  getTaskOccurrencePosition,
  getTaskOccurrenceStatusLabel,
  groupTaskOccurrencesForToday,
  isTaskOccurrenceInOverdueGroup,
  isTaskOccurrenceOnTodaySurface,
  isTaskOccurrenceOverdue,
  matchesTaskOccurrenceStatusFilter,
  sortTaskOccurrences,
} from './task-occurrence-presentation';

const i18n = createI18n({
  legacy: false,
  locale: 'en-US',
  messages: { 'en-US': { task: enTask } },
});
const t = i18n.global.t;
const taskHost = createTaskUiHost();
const day = startOfDayMs(new Date(2026, 7, 28, 12).getTime());
const now = day + 12 * 60 * 60_000;

function occurrence(
  id: string,
  overrides: Partial<TaskOccurrenceClientDTO> = {},
): TaskOccurrenceClientDTO {
  return {
    id: id as TaskOccurrenceClientDTO['id'],
    planId: 'plan-a' as TaskOccurrenceClientDTO['planId'],
    identityId: 'identity-a' as TaskOccurrenceClientDTO['identityId'],
    occurrenceKey: `plan-a:${id}`,
    scheduleSnapshot: {
      date: '2026-08-28' as TaskOccurrenceClientDTO['scheduleSnapshot']['date'],
      timing: { kind: 'At', time: '09:00' },
    },
    importanceSnapshot: 'Moderate',
    status: 'Pending',
    actualStartAt: null,
    result: null,
    checklistState: [],
    dueAt: day + 9 * 60 * 60_000,
    isOverdue: false,
    version: 1,
    createdAt: day,
    updatedAt: day,
    deletedAt: null,
    ...overrides,
  };
}

describe('task occurrence presentation', () => {
  it('places today and unresolved overdue occurrences on Today while future occurrences stay out', () => {
    const today = occurrence('today');
    const todayLater = occurrence('today-later', { dueAt: day + 18 * 60 * 60_000 });
    const yesterdayOpen = occurrence('yesterday', { dueAt: day - 86_400_000 + 9 * 60 * 60_000 });
    const yesterdayCompleted = occurrence('done', {
      dueAt: day - 86_400_000 + 9 * 60 * 60_000,
      status: 'Completed',
    });
    const tomorrow = occurrence('tomorrow', { dueAt: day + 86_400_000 + 9 * 60 * 60_000 });

    expect(isTaskOccurrenceOnTodaySurface(today, taskHost, now)).toBe(true);
    expect(isTaskOccurrenceOnTodaySurface(todayLater, taskHost, now)).toBe(true);
    expect(isTaskOccurrenceOnTodaySurface(yesterdayOpen, taskHost, now)).toBe(true);
    expect(isTaskOccurrenceOnTodaySurface(yesterdayCompleted, taskHost, now)).toBe(false);
    const overdueCompletedToday = occurrence('done-today', {
      dueAt: day - 86_400_000 + 9 * 60 * 60_000,
      status: 'Completed',
      result: {
        kind: 'Completed',
        recordedAt: now - 60_000,
        actualDurationMinutes: null,
        note: null,
        rating: null,
      },
    });
    expect(isTaskOccurrenceOnTodaySurface(overdueCompletedToday, taskHost, now)).toBe(true);
    const overdueCompletedYesterday = occurrence('done-yesterday', {
      dueAt: day - 2 * 86_400_000 + 9 * 60 * 60_000,
      status: 'Completed',
      result: {
        kind: 'Completed',
        recordedAt: day - 60_000,
        actualDurationMinutes: null,
        note: null,
        rating: null,
      },
    });
    expect(isTaskOccurrenceOnTodaySurface(overdueCompletedYesterday, taskHost, now)).toBe(false);
    expect(isTaskOccurrenceOnTodaySurface(tomorrow, taskHost, now)).toBe(false);
  });

  it('derives due time and overdue status from the occurrence time config', () => {
    const morning = occurrence('morning');
    const evening = occurrence('evening', {
      scheduleSnapshot: {
        date: '2026-08-28' as TaskOccurrenceClientDTO['scheduleSnapshot']['date'],
        timing: { kind: 'Window', start: '17:00', end: '18:00' },
      },
      dueAt: day + 18 * 60 * 60_000,
    });

    expect(getTaskOccurrenceDueAt(morning)).toBe(day + 9 * 60 * 60_000);
    expect(isTaskOccurrenceOverdue(morning, now)).toBe(true);
    expect(getTaskOccurrenceStatusLabel(t, morning, now)).toBe('Overdue');
    expect(isTaskOccurrenceOverdue(evening, now)).toBe(false);
  });

  it('keeps repeat position scoped to the same plan and honors durable instance count', () => {
    const first = occurrence('a', { dueAt: day + 9 * 60 * 60_000 });
    const second = occurrence('b', { dueAt: day + 86_400_000 + 9 * 60 * 60_000 });
    const other = occurrence('c', {
      planId: 'plan-b' as TaskOccurrenceClientDTO['planId'],
    });

    expect(
      getTaskOccurrencePosition(second, [other, second, first], {
        occurrenceCount: 8,
      } as Pick<TaskPlanClientDTO, 'occurrenceCount'>),
    ).toEqual({ position: 2, total: 8 });
  });

  it('sorts by time, status, or plan title without mutating source input', () => {
    const later = occurrence('later', {
      planId: 'plan-z' as TaskOccurrenceClientDTO['planId'],
      scheduleSnapshot: {
        date: '2026-08-28' as TaskOccurrenceClientDTO['scheduleSnapshot']['date'],
        timing: { kind: 'At', time: '15:00' },
      },
      dueAt: day + 15 * 60 * 60_000,
    });
    const completed = occurrence('completed', {
      planId: 'plan-a' as TaskOccurrenceClientDTO['planId'],
      status: 'Completed',
    });
    const source = [later, completed];
    const titleFor = (id: string) => (id === 'plan-a' ? 'Alpha' : 'Zulu');

    expect(sortTaskOccurrences(source, 'time', titleFor).map((item) => item.id)).toEqual([
      'completed',
      'later',
    ]);
    expect(sortTaskOccurrences(source, 'status', titleFor).map((item) => item.id)).toEqual([
      'later',
      'completed',
    ]);
    expect(sortTaskOccurrences(source, 'title', titleFor).map((item) => item.id)).toEqual([
      'completed',
      'later',
    ]);
    expect(source).toEqual([later, completed]);
  });
});

describe('Today workbench overdue grouping', () => {
  it('keeps a historical unresolved occurrence in the overdue group, not in Today', () => {
    const history = occurrence('history', { dueAt: day - 4 * 86_400_000 + 9 * 60 * 60_000 });
    const laterToday = occurrence('later-today', { dueAt: day + 18 * 60 * 60_000 });
    const grouped = groupTaskOccurrencesForToday([history, laterToday], taskHost, now);

    expect(grouped.overdue.map((item) => item.id)).toEqual(['history']);
    expect(grouped.today.map((item) => item.id)).toEqual(['later-today']);
    expect(isTaskOccurrenceInOverdueGroup(history, now)).toBe(true);
  });

  it('moves a due-today unresolved occurrence into overdue once its due time passed, once only', () => {
    const dueTodayPast = occurrence('due-today-past', { dueAt: day + 9 * 60 * 60_000 });
    const dueTodayLater = occurrence('due-today-later', { dueAt: day + 18 * 60 * 60_000 });
    // A merged read (bounded day + historical open) can return the same row twice.
    const grouped = groupTaskOccurrencesForToday(
      [dueTodayPast, dueTodayPast, dueTodayLater],
      taskHost,
      now,
    );

    expect(grouped.overdue.map((item) => item.id)).toEqual(['due-today-past']);
    expect(grouped.today.map((item) => item.id)).toEqual(['due-today-later']);
  });

  it('treats an all-day occurrence as due at the end of its product day', () => {
    const allDay = occurrence('all-day', {
      scheduleSnapshot: {
        date: '2026-08-28' as TaskOccurrenceClientDTO['scheduleSnapshot']['date'],
        timing: { kind: 'AllDay' },
      },
      dueAt: day + 24 * 60 * 60_000 - 1,
    });
    const afterMidnight = day + 25 * 60 * 60_000;

    expect(isTaskOccurrenceOverdue(allDay, now)).toBe(false);
    expect(isTaskOccurrenceOverdue(allDay, afterMidnight)).toBe(true);
    expect(
      groupTaskOccurrencesForToday([allDay], taskHost, now).today.map((item) => item.id),
    ).toEqual(['all-day']);
    expect(
      groupTaskOccurrencesForToday([allDay], taskHost, afterMidnight).overdue.map(
        (item) => item.id,
      ),
    ).toEqual(['all-day']);
  });

  it('never promotes a terminal occurrence back into the overdue group', () => {
    for (const status of ['Completed', 'Missed', 'Skipped'] as const) {
      const terminal = occurrence(status.toLowerCase(), {
        dueAt: day - 86_400_000,
        status,
      });
      expect(isTaskOccurrenceInOverdueGroup(terminal, now)).toBe(false);
      expect(groupTaskOccurrencesForToday([terminal], taskHost, now).overdue).toEqual([]);
    }
  });

  it('separates the derived Overdue filter from Missed and keeps status filters literal', () => {
    const history = occurrence('history', { dueAt: day - 4 * 86_400_000 });
    const inProgressHistory = occurrence('in-progress-history', {
      dueAt: day - 2 * 86_400_000,
      status: 'InProgress',
    });
    const confirmedMissed = occurrence('missed', {
      dueAt: day - 86_400_000,
      status: 'Missed',
    });

    expect(matchesTaskOccurrenceStatusFilter(history, 'overdue', now)).toBe(true);
    expect(matchesTaskOccurrenceStatusFilter(inProgressHistory, 'overdue', now)).toBe(true);
    expect(matchesTaskOccurrenceStatusFilter(confirmedMissed, 'overdue', now)).toBe(false);
    expect(matchesTaskOccurrenceStatusFilter(history, 'Missed', now)).toBe(false);
    expect(matchesTaskOccurrenceStatusFilter(confirmedMissed, 'Missed', now)).toBe(true);
    expect(matchesTaskOccurrenceStatusFilter(history, 'Pending', now)).toBe(true);
    expect(matchesTaskOccurrenceStatusFilter(inProgressHistory, 'Pending', now)).toBe(false);
    expect(matchesTaskOccurrenceStatusFilter(confirmedMissed, 'all', now)).toBe(true);
  });

  it('counts open occurrences once per id for the shared capsule badge', () => {
    const history = occurrence('history', { dueAt: day - 86_400_000 });
    const today = occurrence('today', { dueAt: day + 18 * 60 * 60_000 });
    const inProgress = occurrence('in-progress', { status: 'InProgress' });
    const completed = occurrence('completed', { status: 'Completed' });

    expect(countOpenTaskOccurrences([history, history, today, inProgress, completed])).toBe(3);
  });
});
