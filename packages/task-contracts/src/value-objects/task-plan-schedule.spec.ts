import { describe, expect, it } from 'vitest';
import {
  TaskPlanScheduleSchema,
  parsePersistedTaskPlanSchedule,
  TaskRecurrenceEndKind,
  TaskTimingKind,
} from './task-plan-schedule';

const allDay = { kind: TaskTimingKind.AllDay } as const;

describe('TaskPlanScheduleSchema', () => {
  it('accepts a one-time calendar task without a recurrence side channel', () => {
    expect(
      TaskPlanScheduleSchema.parse({ kind: 'OneTime', date: '2026-09-08', timing: allDay }),
    ).toEqual({ kind: 'OneTime', date: '2026-09-08', timing: allDay });
  });

  it('accepts recurring schedule with an explicit end algebra', () => {
    expect(
      TaskPlanScheduleSchema.parse({
        kind: 'Recurring',
        startDate: '2026-09-08',
        timing: { kind: 'At', time: '09:30' },
        recurrence: {
          frequency: 'Weekly',
          interval: 1,
          byWeekday: [1, 3, 5],
          end: { kind: TaskRecurrenceEndKind.Count, count: 15 },
        },
      }),
    ).toMatchObject({ kind: 'Recurring', startDate: '2026-09-08' });
  });

  it('rejects invalid schedule combinations', () => {
    expect(() =>
      TaskPlanScheduleSchema.parse({
        kind: 'Recurring',
        startDate: '2026-09-08',
        timing: { kind: 'Window', start: '10:00', end: '09:00' },
        recurrence: {
          frequency: 'Weekly',
          interval: 1,
          byWeekday: [],
          end: { kind: 'Never' },
        },
      }),
    ).toThrow();
  });
});

describe('persisted Task schedule decoding', () => {
  it.each([0, 1, 2, 3])(
    'recovers %i historical JSON wrappers without relaxing the request schema',
    (depth) => {
      const schedule = { kind: 'OneTime', date: '2026-12-06', timing: allDay };
      let persisted: unknown = schedule;
      for (let i = 0; i < depth; i++) persisted = JSON.stringify(persisted);
      expect(parsePersistedTaskPlanSchedule(persisted)).toEqual(schedule);
      if (depth) expect(TaskPlanScheduleSchema.safeParse(persisted).success).toBe(false);
    },
  );

  it.each([
    null,
    [],
    'not JSON',
    'null',
    '"bad"',
    { kind: 'OneTime', date: 'bad', timing: allDay },
  ])('rejects invalid persisted schedules: %j', (value) => {
    expect(() => parsePersistedTaskPlanSchedule(value)).toThrow();
  });
});
