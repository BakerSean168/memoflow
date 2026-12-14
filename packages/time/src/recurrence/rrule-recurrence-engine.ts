import * as rruleNamespace from 'rrule';
import type { Options, Weekday } from 'rrule';
import { asHm, asYmd, isHmShape, isYmdShape } from '../codec/brand';
import { combineYmdHmWithTimeZone } from '../timezone/wall-clock';
import { isIanaTimeZoneId } from '../timezone/time-zone';
import type { Instant } from '../types';
import type {
  RecurrenceEnginePort,
  RecurrenceFrequency,
  RecurrenceSchedule,
  RecurrenceWeekday,
} from './recurrence-engine.port';

type RRuleConstructor = typeof import('rrule').RRule;
type RRuleRuntimeNamespace = {
  RRule?: RRuleConstructor;
  default?: { RRule?: RRuleConstructor };
};

function resolveRRuleConstructor(): RRuleConstructor {
  const runtime = rruleNamespace as unknown as RRuleRuntimeNamespace;
  const constructor = runtime.RRule ?? runtime.default?.RRule;
  if (constructor == null) {
    throw new TypeError('rrule runtime does not expose RRule');
  }
  return constructor;
}

const RRule = resolveRRuleConstructor();

const FREQUENCY_MAP: Record<RecurrenceFrequency, number> = {
  daily: RRule.DAILY,
  weekly: RRule.WEEKLY,
  monthly: RRule.MONTHLY,
  yearly: RRule.YEARLY,
};

const WEEKDAY_MAP: Record<RecurrenceWeekday, Weekday> = {
  0: RRule.SU,
  1: RRule.MO,
  2: RRule.TU,
  3: RRule.WE,
  4: RRule.TH,
  5: RRule.FR,
  6: RRule.SA,
};

/**
 * Extra floating calendar window applied around timezone transition boundaries.
 * A wall-clock time that falls inside a DST gap resolves to a later absolute
 * instant, so its occurrence can land outside the naive floating window of a
 * segmented sweep. One day comfortably covers any real-world zone transition
 * while keeping the enumerated candidate set tiny; the absolute range filter
 * below still enforces the product contract.
 */
const DST_BOUNDARY_CANDIDATE_PAD_MS = 24 * 60 * 60 * 1000;

function floatingWallDate(schedule: RecurrenceSchedule): Date {
  const [year, month, day] = schedule.startDate.split('-').map(Number);
  const [hour, minute] = schedule.localTime.split(':').map(Number);
  return new Date(Date.UTC(year, month - 1, day, hour, minute, 0, 0));
}

function zonedParts(
  instant: Instant,
  timeZone: string,
): { year: number; month: number; day: number; hour: number; minute: number; second: number } {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  const bag: Record<string, string> = {};
  for (const part of formatter.formatToParts(new Date(instant))) {
    if (part.type !== 'literal') bag[part.type] = part.value;
  }
  return {
    year: Number(bag.year),
    month: Number(bag.month),
    day: Number(bag.day),
    hour: Number(bag.hour),
    minute: Number(bag.minute),
    second: Number(bag.second),
  };
}

/**
 * Convert an absolute boundary to rrule's floating UTC-shaped calendar space.
 * We intentionally do not use rrule's TZID implementation: product zone semantics
 * remain owned by ADR-037 and are stable across CJS/ESM/host timezone differences.
 */
function instantToFloatingDate(instant: Instant, timeZone: string): Date {
  const parts = zonedParts(instant, timeZone);
  const millis = ((instant % 1000) + 1000) % 1000;
  return new Date(
    Date.UTC(
      parts.year,
      parts.month - 1,
      parts.day,
      parts.hour,
      parts.minute,
      parts.second,
      millis,
    ),
  );
}

function floatingDateToInstant(date: Date, timeZone: string): Instant {
  const ymd = asYmd(
    `${String(date.getUTCFullYear()).padStart(4, '0')}-${String(date.getUTCMonth() + 1).padStart(2, '0')}-${String(date.getUTCDate()).padStart(2, '0')}`,
  );
  const hm = asHm(
    `${String(date.getUTCHours()).padStart(2, '0')}:${String(date.getUTCMinutes()).padStart(2, '0')}`,
  );
  const resolved = combineYmdHmWithTimeZone(ymd, hm, timeZone);
  if (resolved == null) {
    throw new TypeError(`Unable to resolve recurrence wall time ${ymd} ${hm} in ${timeZone}`);
  }
  return resolved;
}

function assertSchedule(schedule: RecurrenceSchedule): void {
  if (!isYmdShape(schedule.startDate)) {
    throw new TypeError(`Invalid recurrence startDate: ${schedule.startDate}`);
  }
  if (!isHmShape(schedule.localTime)) {
    throw new TypeError(`Invalid recurrence localTime: ${schedule.localTime}`);
  }
  if (!isIanaTimeZoneId(schedule.timeZone)) {
    throw new TypeError(`Invalid recurrence timeZone: ${schedule.timeZone}`);
  }
  if (!Number.isInteger(schedule.interval) || schedule.interval < 1) {
    throw new TypeError(`Recurrence interval must be a positive integer: ${schedule.interval}`);
  }
  if (schedule.frequency === 'weekly' && schedule.byWeekday.length === 0) {
    throw new TypeError('Weekly recurrence requires at least one byWeekday value');
  }
  if (schedule.count != null && (!Number.isInteger(schedule.count) || schedule.count < 1)) {
    throw new TypeError(`Recurrence count must be a positive integer: ${schedule.count}`);
  }
  if (schedule.until != null && !Number.isFinite(schedule.until)) {
    throw new TypeError(`Recurrence until must be a finite Instant: ${String(schedule.until)}`);
  }
}

function toOptions(schedule: RecurrenceSchedule): Partial<Options> {
  assertSchedule(schedule);
  return {
    freq: FREQUENCY_MAP[schedule.frequency],
    dtstart: floatingWallDate(schedule),
    interval: schedule.interval,
    // Match MemoFlow's existing Monday-based calendar-week semantics.
    wkst: RRule.MO,
    byweekday:
      schedule.frequency === 'weekly'
        ? schedule.byWeekday.map((weekday) => WEEKDAY_MAP[weekday])
        : null,
    count: schedule.count,
    until: schedule.until == null ? null : instantToFloatingDate(schedule.until, schedule.timeZone),
    // Keep rrule in floating calendar space; ADR-037 owns IANA conversion.
    tzid: null,
  };
}

/** rrule@2.8.1 adapter. Third-party types terminate in this file. */
export function createRRuleRecurrenceEngine(): RecurrenceEnginePort {
  return {
    between(schedule, range) {
      if (!Number.isFinite(range.from) || !Number.isFinite(range.to) || range.from > range.to) {
        throw new TypeError('Invalid recurrence range');
      }
      const inclusive = range.inclusive ?? true;
      const rule = new RRule(toOptions(schedule));
      const floatingFrom = instantToFloatingDate(range.from, schedule.timeZone);
      const floatingTo = instantToFloatingDate(range.to, schedule.timeZone);
      // Expand the floating candidate window around timezone transition
      // boundaries. rrule enumerates candidates in floating calendar space; a
      // wall time inside a DST gap (e.g. 02:30 on a spring-forward day) shifts
      // forward when resolved to an instant, so it can fall after the naive
      // window end. Without the pad a segmented sweep drops it in the segment
      // that contains the gap and never sees it again, while a whole-day sweep
      // would still find it. Resolve first, then filter/dedupe by absolute time
      // so segmented and whole-day scans agree without changing the contract.
      const occurrences = rule.between(
        new Date(floatingFrom.getTime() - DST_BOUNDARY_CANDIDATE_PAD_MS),
        new Date(floatingTo.getTime() + DST_BOUNDARY_CANDIDATE_PAD_MS),
        true,
      );
      const resolved = occurrences.map((date) => floatingDateToInstant(date, schedule.timeZone));
      // Overlaps (fall-back) can surface the same absolute instant from multiple
      // floating candidates; emit each resolved instant at most once.
      const unique = [...new Set(resolved)].sort((left, right) => left - right);
      return unique.filter((value) =>
        inclusive
          ? value >= range.from && value <= range.to
          : value > range.from && value < range.to,
      );
    },

    next(schedule, after, inclusive = false) {
      if (!Number.isFinite(after)) {
        throw new TypeError(`Invalid recurrence boundary: ${String(after)}`);
      }
      const rule = new RRule(toOptions(schedule));
      const satisfies = (value: Instant): boolean => (inclusive ? value >= after : value > after);
      const floatingAfter = instantToFloatingDate(after, schedule.timeZone);
      // Gap/overlap resolution can move an occurrence by up to the transition
      // jump relative to its floating wall time, so the next absolute occurrence
      // may have a floating wall time before `after` (a gap shifted forward past
      // the boundary) or after it (an overlap resolved to the earlier instant).
      // Enumerate the floating window around the boundary, then apply the
      // absolute ordering contract instead of trusting floating order.
      const near = rule.between(
        new Date(floatingAfter.getTime() - DST_BOUNDARY_CANDIDATE_PAD_MS),
        new Date(floatingAfter.getTime() + DST_BOUNDARY_CANDIDATE_PAD_MS),
        true,
      );
      const resolvedNear = near
        .map((date) => floatingDateToInstant(date, schedule.timeZone))
        .sort((left, right) => left - right);
      const hit = resolvedNear.find(satisfies);
      if (hit != null) return hit;

      // No occurrence resolves into the padded window; continue in floating
      // space strictly after it, re-checking the absolute bound per candidate.
      let cursor = new Date(floatingAfter.getTime() + DST_BOUNDARY_CANDIDATE_PAD_MS);
      let occurrence = rule.after(cursor, false);
      while (occurrence != null) {
        const candidate = floatingDateToInstant(occurrence, schedule.timeZone);
        if (satisfies(candidate)) return candidate;
        cursor = occurrence;
        occurrence = rule.after(cursor, false);
      }
      return null;
    },
  };
}
