import { afterEach, describe, expect, it } from 'vitest';
import {
  asHm,
  asInstant,
  asYmd,
  combineYmdHmWithTimeZone,
  createDateFnsEngine,
  createTimeContext,
  createTimeFacade,
  requireTimeZoneId,
  type RecurrenceEnginePort,
  type RecurrenceSchedule,
} from '../index';
import { createRRuleRecurrenceEngine } from '../recurrence/rrule-recurrence-engine';

const originalTz = process.env.TZ;

/**
 * Mirror durable-local.runtime `latestWallClockDue`: each sweep advances the scan
 * cursor once a segment yields no new occurrence, and an emitted absolute instant
 * is deduplicated the way the runtime deduplicates by occurrenceKey.
 */
function segmentedWallClockScan(
  engine: RecurrenceEnginePort,
  schedule: RecurrenceSchedule,
  startAt: number,
  endAt: number,
  stepMs: number,
): number[] {
  let from = startAt;
  const emitted = new Set<number>();
  for (let at = startAt; at <= endAt; at += stepMs) {
    const candidates = engine.between(schedule, {
      from: asInstant(from),
      to: asInstant(Math.max(at, from)),
      inclusive: true,
    });
    const latest = candidates[candidates.length - 1];
    if (latest == null || emitted.has(Number(latest))) {
      from = Math.max(at, from);
      continue;
    }
    emitted.add(Number(latest));
  }
  return [...emitted].sort((left, right) => left - right);
}

afterEach(() => {
  if (originalTz === undefined) delete process.env.TZ;
  else process.env.TZ = originalTz;
});

describe('TIME-1206 host-timezone boundary characterization', () => {
  it('keeps host-local date-fns behavior confined to the raw engine seam', () => {
    const instant = asInstant(Date.parse('2025-12-31T16:30:00.000Z'));

    process.env.TZ = 'UTC';
    const utcYmd = createDateFnsEngine().toYmd(instant);
    process.env.TZ = 'Asia/Tokyo';
    const tokyoYmd = createDateFnsEngine().toYmd(instant);

    expect(utcYmd).toBe('2025-12-31');
    expect(tokyoYmd).toBe('2026-01-01');
    expect(utcYmd).not.toBe(tokyoYmd);
  });

  it('uses explicit context for canonical locale-sensitive presentation', () => {
    const instant = asInstant(Date.parse('2026-01-07T12:00:00.000Z'));
    const context = createTimeContext({ timeZone: 'UTC', weekStartsOn: 1 });
    const zh = createTimeFacade({ context, presentation: { locale: 'zh-CN' } }).format.date(
      instant,
    );
    const en = createTimeFacade({ context, presentation: { locale: 'en-US' } }).format.date(
      instant,
    );

    expect(zh).toContain('2026');
    expect(en).toContain('2026');
    expect(en).not.toBe(zh);
  });

  it('honors explicit weekStartsOn without consulting host timezone', () => {
    const instant = asInstant(Date.parse('2026-01-07T12:00:00.000Z'));
    process.env.TZ = 'America/Los_Angeles';
    const monday = createTimeFacade({
      context: createTimeContext({ timeZone: 'UTC', weekStartsOn: 1 }),
    });
    const sunday = createTimeFacade({
      context: createTimeContext({ timeZone: 'UTC', weekStartsOn: 0 }),
    });

    expect(new Date(monday.calendar.startOfWeek(instant)).toISOString()).toBe(
      '2026-01-05T00:00:00.000Z',
    );
    expect(new Date(sunday.calendar.startOfWeek(instant)).toISOString()).toBe(
      '2026-01-04T00:00:00.000Z',
    );
  });

  it('keeps explicit IANA wall-clock conversion independent from process timezone', () => {
    const ymd = asYmd('2026-01-01');
    const hm = asHm('09:15');

    process.env.TZ = 'UTC';
    const fromUtcHost = combineYmdHmWithTimeZone(ymd, hm, requireTimeZoneId('Asia/Tokyo'));
    process.env.TZ = 'America/Los_Angeles';
    const fromLaHost = combineYmdHmWithTimeZone(ymd, hm, requireTimeZoneId('Asia/Tokyo'));

    expect(fromUtcHost).toBe(Date.parse('2026-01-01T00:15:00.000Z'));
    expect(fromLaHost).toBe(fromUtcHost);
  });

  it('freezes DST gap behavior as shift-forward for New York', () => {
    expect(
      combineYmdHmWithTimeZone(
        asYmd('2026-03-08'),
        asHm('02:30'),
        requireTimeZoneId('America/New_York'),
      ),
    ).toBe(Date.parse('2026-03-08T07:30:00.000Z'));
  });

  it('freezes DST overlap behavior as the earlier occurrence for New York', () => {
    expect(
      combineYmdHmWithTimeZone(
        asYmd('2026-11-01'),
        asHm('01:30'),
        requireTimeZoneId('America/New_York'),
      ),
    ).toBe(Date.parse('2026-11-01T05:30:00.000Z'));
  });

  it('freezes DST gap behavior as shift-forward for Europe/Berlin', () => {
    expect(
      combineYmdHmWithTimeZone(
        asYmd('2026-03-29'),
        asHm('02:30'),
        requireTimeZoneId('Europe/Berlin'),
      ),
    ).toBe(Date.parse('2026-03-29T01:30:00.000Z')); // 02:30 CET -> 03:30 CEST
  });

  it('freezes DST overlap behavior as the earlier occurrence for Europe/Berlin', () => {
    expect(
      combineYmdHmWithTimeZone(
        asYmd('2026-10-25'),
        asHm('02:30'),
        requireTimeZoneId('Europe/Berlin'),
      ),
    ).toBe(Date.parse('2026-10-25T00:30:00.000Z')); // 02:30 CEST, before the fall-back
  });

  it('fires a spring-forward gap reminder once when swept in segments', () => {
    const engine = createRRuleRecurrenceEngine();
    const schedule: RecurrenceSchedule = {
      startDate: asYmd('2026-03-08'),
      localTime: asHm('02:30'),
      timeZone: requireTimeZoneId('America/New_York'),
      frequency: 'daily',
      interval: 1,
      byWeekday: [],
      count: null,
      until: null,
    };

    // Desktop keeps running across the 02:00 EST -> 03:00 EDT gap and sweeps in
    // 30s segments; the nonexistent 02:30 must shift forward to 03:30 EDT once.
    const segmented = segmentedWallClockScan(
      engine,
      schedule,
      Date.parse('2026-03-08T06:59:00.000Z'),
      Date.parse('2026-03-08T08:00:00.000Z'),
      30_000,
    );
    const wholeDay = engine
      .between(schedule, {
        from: asInstant(Date.parse('2026-03-08T05:00:00.000Z')),
        to: asInstant(Date.parse('2026-03-09T03:59:59.999Z')),
        inclusive: true,
      })
      .map((value) => Number(value));

    expect(wholeDay).toEqual([Date.parse('2026-03-08T07:30:00.000Z')]);
    expect(segmented).toEqual(wholeDay);
  });

  it('fires a fall-back overlap reminder once at the earlier instant when swept in segments', () => {
    const engine = createRRuleRecurrenceEngine();
    const schedule: RecurrenceSchedule = {
      startDate: asYmd('2026-11-01'),
      localTime: asHm('01:30'),
      timeZone: requireTimeZoneId('America/New_York'),
      frequency: 'daily',
      interval: 1,
      byWeekday: [],
      count: null,
      until: null,
    };

    const segmented = segmentedWallClockScan(
      engine,
      schedule,
      Date.parse('2026-11-01T05:00:00.000Z'),
      Date.parse('2026-11-01T08:00:00.000Z'),
      30_000,
    );
    const wholeDay = engine
      .between(schedule, {
        from: asInstant(Date.parse('2026-11-01T04:00:00.000Z')),
        to: asInstant(Date.parse('2026-11-02T04:59:59.999Z')),
        inclusive: true,
      })
      .map((value) => Number(value));

    expect(wholeDay).toEqual([Date.parse('2026-11-01T05:30:00.000Z')]);
    expect(segmented).toEqual(wholeDay);
  });

  it('fires a Berlin spring-forward gap reminder once when swept in segments', () => {
    const engine = createRRuleRecurrenceEngine();
    const schedule: RecurrenceSchedule = {
      startDate: asYmd('2026-03-29'),
      localTime: asHm('02:30'),
      timeZone: requireTimeZoneId('Europe/Berlin'),
      frequency: 'daily',
      interval: 1,
      byWeekday: [],
      count: null,
      until: null,
    };

    const segmented = segmentedWallClockScan(
      engine,
      schedule,
      Date.parse('2026-03-29T00:59:00.000Z'),
      Date.parse('2026-03-29T02:00:00.000Z'),
      30_000,
    );
    const wholeDay = engine
      .between(schedule, {
        from: asInstant(Date.parse('2026-03-28T23:00:00.000Z')),
        to: asInstant(Date.parse('2026-03-29T21:59:59.999Z')),
        inclusive: true,
      })
      .map((value) => Number(value));

    expect(wholeDay).toEqual([Date.parse('2026-03-29T01:30:00.000Z')]);
    expect(segmented).toEqual(wholeDay);
  });

  it('fires a Berlin fall-back overlap reminder once at the earlier instant when swept in segments', () => {
    const engine = createRRuleRecurrenceEngine();
    const schedule: RecurrenceSchedule = {
      startDate: asYmd('2026-10-25'),
      localTime: asHm('02:30'),
      timeZone: requireTimeZoneId('Europe/Berlin'),
      frequency: 'daily',
      interval: 1,
      byWeekday: [],
      count: null,
      until: null,
    };

    const segmented = segmentedWallClockScan(
      engine,
      schedule,
      Date.parse('2026-10-24T23:30:00.000Z'),
      Date.parse('2026-10-25T01:30:00.000Z'),
      30_000,
    );
    const wholeDay = engine
      .between(schedule, {
        from: asInstant(Date.parse('2026-10-24T22:00:00.000Z')),
        to: asInstant(Date.parse('2026-10-25T22:59:59.999Z')),
        inclusive: true,
      })
      .map((value) => Number(value));

    expect(wholeDay).toEqual([Date.parse('2026-10-25T00:30:00.000Z')]);
    expect(segmented).toEqual(wholeDay);
  });
});
