import type { CalendarEventProjection } from '@memoflow/schedule-contracts';
import { ref } from 'vue';
import type { PlannerProjectionSource } from '@memoflow/schedule-ui';
import { plannerProjectionSourceLabel } from '@memoflow/schedule-ui';
import { getProductTime, productTimeRevision } from '@memoflow/app-vue/shared/utils/product-time';

export interface CalendarEventItem {
  id: string;
  title: string;
  startTime: number;
  endTime: number;
  displayMode: 'timed' | 'all-day';
  source: PlannerProjectionSource;
  originalId: string;
}

export interface ScheduleCapsuleSnapshot {
  kind: 'empty' | 'current' | 'upcoming';
  event: CalendarEventItem | null;
  minutesUntilStart: number | null;
}

export function toLocalDateKey(value: Date | number, _host?: unknown): string {
  void productTimeRevision.value;
  const instant = typeof value === 'number' ? value : value.getTime();
  return String(getProductTime().calendar.toYmd(instant));
}

export function formatCapsuleTime(ms: number, _host?: unknown): string {
  void productTimeRevision.value;
  return getProductTime().format.hm(ms);
}

export function calendarEventSourceLabel(
  source: PlannerProjectionSource,
  translate: (key: string) => string,
): string {
  return plannerProjectionSourceLabel(source, translate);
}

const capsuleEvents = ref<CalendarEventItem[]>([
  {
    id: 'schedule-entry-1',
    title: 'Deep work / 深度工作',
    startTime: Date.parse('2026-10-01T09:00:00Z'),
    endTime: Date.parse('2026-10-01T10:00:00Z'),
    displayMode: 'timed',
    source: 'schedule',
    originalId: 'entry-1',
  },
  {
    id: 'task-occurrence-1',
    title: 'Review task / 复盘任务',
    startTime: Date.parse('2026-10-01T10:30:00Z'),
    endTime: Date.parse('2026-10-01T11:00:00Z'),
    displayMode: 'timed',
    source: 'task',
    originalId: 'task-occurrence-1',
  },
  {
    id: 'goal-target-1',
    title: 'Goal target / 目标节点',
    startTime: Date.parse('2026-10-01T11:30:00Z'),
    endTime: Date.parse('2026-10-01T12:00:00Z'),
    displayMode: 'timed',
    source: 'goal',
    originalId: 'goal-1',
  },
  {
    id: 'routine-occurrence-1',
    title: 'Routine / 例行',
    startTime: Date.parse('2026-10-01T12:30:00Z'),
    endTime: Date.parse('2026-10-01T13:00:00Z'),
    displayMode: 'timed',
    source: 'routine',
    originalId: 'routine-1',
  },
]);

function resolveScheduleCapsule(
  events: CalendarEventItem[],
  nowMs: number = Date.now(),
): ScheduleCapsuleSnapshot {
  const todayKey = toLocalDateKey(nowMs);
  const todays = events
    .filter(
      (event) =>
        toLocalDateKey(event.startTime) === todayKey || toLocalDateKey(event.endTime) === todayKey,
    )
    .sort((a, b) => a.startTime - b.startTime);
  const current = todays.find(
    (event) => event.displayMode === 'timed' && event.startTime <= nowMs && event.endTime > nowMs,
  );
  if (current) return { kind: 'current', event: current, minutesUntilStart: null };
  const upcoming = todays.find((event) => event.startTime > nowMs);
  if (upcoming) {
    return {
      kind: 'upcoming',
      event: upcoming,
      minutesUntilStart: Math.max(0, Math.round((upcoming.startTime - nowMs) / 60_000)),
    };
  }
  return { kind: 'empty', event: null, minutesUntilStart: null };
}

export function useCalendarView() {
  return {
    capsuleEvents,
    async ensureTodayLoaded() {},
    getScheduleCapsuleSnapshot(nowMs: number = Date.now()) {
      return resolveScheduleCapsule(capsuleEvents.value, nowMs);
    },
  };
}

export type ScheduleCapsuleGroupKind = 'all-day' | 'in-progress' | 'upcoming';

export interface ScheduleCapsuleGroupRow {
  event: CalendarEventItem;
  projection: CalendarEventProjection;
  /** The earliest future row in the upcoming group. */
  isNext: boolean;
}

export interface ScheduleCapsuleGroup {
  kind: ScheduleCapsuleGroupKind;
  rows: ScheduleCapsuleGroupRow[];
}

/** Task occurrence states that must never be offered as upcoming work. */
const TERMINAL_TASK_STATUSES = new Set(['Completed', 'Skipped', 'Missed']);

/**
 * Group the loaded canonical projections into the capsule's three sections.
 *
 * - All-day projections use the projection contract's inclusive Ymd boundaries.
 * - Timed projections use `[start, end)` intersection with the session day and only
 *   count as "in progress" when the projection carries a real end instant. Point-like
 *   markers (Task `At`, Routine wall-clock) never gain a fabricated duration.
 * - Intersecting multi-day projections are kept, sorted by start time and stable
 *   projection key; equal starts are never de-duplicated by title.
 */
export function deriveScheduleCapsuleGroups(
  projections: readonly CalendarEventProjection[],
  capsuleEvents: readonly CalendarEventItem[],
  nowMs: number = Date.now(),
  _host?: unknown,
): ScheduleCapsuleGroup[] {
  const today = toLocalDateKey(nowMs);
  const eventByKey = new Map(
    capsuleEvents.map((event) => [`${event.source}:${event.originalId}`, event]),
  );
  const seen = new Set<string>();
  const grouped: Record<ScheduleCapsuleGroupKind, ScheduleCapsuleGroupRow[]> = {
    'all-day': [],
    'in-progress': [],
    upcoming: [],
  };

  for (const projection of projections) {
    const key = `${projection.sourceType}:${projection.sourceId}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const event = eventByKey.get(key);
    if (!event) continue;

    if (
      projection.sourceType === 'task' &&
      TERMINAL_TASK_STATUSES.has(String(projection.displayMetadata.status))
    ) {
      continue;
    }

    let kind: ScheduleCapsuleGroupKind | null = null;
    if (projection.allDay) {
      const startKey = String(projection.start);
      const endKey = projection.end == null ? startKey : String(projection.end);
      // Inclusive all-day boundaries: the projection is present on every day it covers.
      if (startKey <= today && endKey >= today) kind = 'all-day';
    } else {
      const start = Number(projection.start);
      if (projection.end == null) {
        // Point-like marker: only a future occurrence today is still relevant.
        if (start > nowMs && toLocalDateKey(start) === today) kind = 'upcoming';
      } else {
        const end = Number(projection.end);
        const intersectsToday =
          toLocalDateKey(start) <= today && toLocalDateKey(Math.max(start, end - 1)) >= today;
        if (intersectsToday && end > nowMs) {
          kind = start <= nowMs ? 'in-progress' : 'upcoming';
        }
      }
    }

    if (kind) grouped[kind].push({ event, projection, isNext: false });
  }

  const compareRows = (a: ScheduleCapsuleGroupRow, b: ScheduleCapsuleGroupRow) =>
    a.event.startTime - b.event.startTime ||
    `${a.projection.sourceType}:${a.projection.sourceId}`.localeCompare(
      `${b.projection.sourceType}:${b.projection.sourceId}`,
    );

  for (const rows of Object.values(grouped)) rows.sort(compareRows);
  if (grouped.upcoming.length) grouped.upcoming[0]!.isNext = true;

  return (['all-day', 'in-progress', 'upcoming'] as const)
    .map((kind) => ({ kind, rows: grouped[kind] }))
    .filter((group) => group.rows.length > 0);
}
