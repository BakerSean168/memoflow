/**
 * useCalendarView - 日历视图聚合 composable
 *
 * 将 CalendarEntry（schedule 模块）、Goal 和 TaskOccurrence 三个来源
 * 统一转换为内部 CalendarEventItem 类型后提供给日历组件渲染。
 */

import { computed } from 'vue';
import { useCalendarOwnerState } from './useCalendarOwnerState';
import type {
  TaskOccurrenceClientDTO,
  TaskOccurrenceStatus,
  TaskPlanClientDTO,
} from '@memoflow/task-contracts';
import type { CalendarEventProjection } from '@memoflow/schedule-contracts';
import {
  derivePlannerConflicts,
  plannerConflictSourceKeys,
  plannerProjectionKey,
} from '@memoflow/schedule-client';
import {
  projectPlannerReadModel,
  projectTaskOccurrence,
  type PlannerProductTimePort,
} from '../planner';
import { plannerProjectionSourceLabel } from '../planner/planner-presentation';
import { type ScheduleTimePort } from '../schedule-ui-host';

// ============ 统一内部事件类型 ============

export interface CalendarEventItem {
  id: string;
  title: string;
  startTime: number; // ms timestamp
  endTime: number; // ms timestamp
  displayMode: 'timed' | 'all-day';
  source: CalendarEventProjection['sourceType'];
  hasConflict?: boolean;
  originalId: string;
  /** Canonical projected fact id; owner id lives on ownerCommandTarget. */
  sourceId?: string;
  /** Present for canonical Planner-derived capsule items. */
  ownerCommandTarget?: CalendarEventProjection['ownerCommandTarget'];
  /** Task detail routes are plan-owned while Planner mutations are occurrence-owned. */
  taskPlanId?: string;
  /** 仅当 source === 'task' 时存在，对应 TaskOccurrenceStatus 值 */
  instanceStatus?: TaskOccurrenceStatus;
}

/**
 * Residual 1282: sole toLocalDateKey — Date | number → YYYY-MM-DD local calendar key.
 * Dual-retired from Day/Week/Month calendar local toDateStr copies.
 * Residual 1321: padStart dual retired onto padTwoDigits sole (Date|number key contract stays local).
 * TIME-1206: date keys are canonical session-calendar Ymd values, not Date-derived storage encodings.
 */
export function toLocalDateKey(value: Date | number, host: ScheduleTimePort): string {
  void host.productTimeRevision.value;
  const instant = typeof value === 'number' ? value : value.getTime();
  return String(host.getProductTime().calendar.toYmd(instant));
}

/**
 * Whether a canonical Planner projection overlaps a view's own window.
 *
 * The shared owner stores hold the union of every fetched window, so each
 * useCalendarView instance scopes its read model to the window it asked for:
 * a week view never renders a neighbouring week's entries, and the shell
 * capsule's today window neither wipes nor leaks into the week. Timed
 * projections use `[start, end)` intersection; point markers (null end) count
 * when they fall inside the window. All-day projections compare inclusive Ymd
 * boundaries, mirroring overlapsPlannerWindow.
 */
function projectionOverlapsWindow(
  projection: CalendarEventProjection,
  windowStart: number,
  windowEnd: number,
  host: ScheduleTimePort,
): boolean {
  if (!projection.allDay) {
    const start = Number(projection.start);
    const end = projection.end == null ? null : Number(projection.end);
    if (end == null) return start >= windowStart && start < windowEnd;
    return start < windowEnd && end > windowStart;
  }
  const time = host.getProductTime();
  const startKey = String(time.calendar.toYmd(windowStart));
  const endKey = String(time.calendar.toYmd(Math.max(windowStart, windowEnd - 1)));
  const projectionEnd = projection.end == null ? projection.start : projection.end;
  return projection.start <= endKey && projectionEnd >= startKey;
}

/**
 * Schedule capsule compatibility alias. Source copy now comes from the same
 * Planner presentation authority used by Day/Week/Month/detail surfaces.
 */
export function calendarEventSourceLabel(
  source: CalendarEventItem['source'],
  translate: (key: string) => string,
): string {
  return plannerProjectionSourceLabel(source, translate);
}

/**
 * TIME-1206: formatCapsuleTime is a thin session Product Time presentation helper.
 * Thin schedule alias for shell capsule consumers (same HH:mm local padStart contract).
 */
export function formatCapsuleTime(ms: number, host: ScheduleTimePort): string {
  void host.productTimeRevision.value;
  return host.getProductTime().format.hm(ms);
}

export type ScheduleCapsuleSnapshot = {
  kind: 'empty' | 'current' | 'upcoming';
  event: CalendarEventItem | null;
  /** Minutes until start (upcoming only). */
  minutesUntilStart: number | null;
};

/**
 * Pick the "current / next" event for the header schedule capsule (V2 §2).
 * Prefers an in-progress timed event; otherwise the next upcoming event today.
 */
export function resolveScheduleCapsule(
  events: CalendarEventItem[],
  nowMs: number,
  host: ScheduleTimePort,
): ScheduleCapsuleSnapshot {
  const todayKey = toLocalDateKey(nowMs, host);
  const todays = events
    .filter(
      (event) =>
        toLocalDateKey(event.startTime, host) === todayKey ||
        toLocalDateKey(event.endTime, host) === todayKey,
    )
    .sort((a, b) => a.startTime - b.startTime);

  const current = todays.find(
    (event) => event.displayMode === 'timed' && event.startTime <= nowMs && event.endTime > nowMs,
  );
  if (current) {
    return { kind: 'current', event: current, minutesUntilStart: null };
  }

  const upcoming = todays.find((event) => event.startTime > nowMs);
  if (upcoming) {
    const minutesUntilStart = Math.max(0, Math.round((upcoming.startTime - nowMs) / 60000));
    return { kind: 'upcoming', event: upcoming, minutesUntilStart };
  }

  // All-day only (or nothing timed left) still counts as "has schedule" when present.
  const allDay = todays.find((event) => event.displayMode === 'all-day');
  if (allDay) {
    return { kind: 'current', event: allDay, minutesUntilStart: null };
  }

  return { kind: 'empty', event: null, minutesUntilStart: null };
}

/** Today-scoped capsule grouping derived from the canonical Planner projections. */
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
  nowMs: number,
  host: ScheduleTimePort,
): ScheduleCapsuleGroup[] {
  const today = toLocalDateKey(nowMs, host);
  const eventByKey = new Map(
    capsuleEvents.map((event) => [`${event.source}:${event.sourceId ?? ''}`, event]),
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
        if (start > nowMs && toLocalDateKey(start, host) === today) kind = 'upcoming';
      } else {
        const end = Number(projection.end);
        const intersectsToday =
          toLocalDateKey(start, host) <= today &&
          toLocalDateKey(Math.max(start, end - 1), host) >= today;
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

export function formatScheduleCapsuleLabel(
  snapshot: ScheduleCapsuleSnapshot,
  t: (key: string, params?: Record<string, unknown>) => string,
  host: ScheduleTimePort,
): string | null {
  if (snapshot.kind === 'empty' || !snapshot.event) return null;
  const event = snapshot.event;
  if (snapshot.kind === 'current') {
    if (event.displayMode === 'all-day') {
      return t('shell.schedule.currentAllDay', { title: event.title });
    }
    return t('shell.schedule.current', {
      start: formatCapsuleTime(event.startTime, host),
      end: formatCapsuleTime(event.endTime, host),
      title: event.title,
    });
  }
  return t('shell.schedule.upcoming', {
    start: formatCapsuleTime(event.startTime, host),
    title: event.title,
    minutes: snapshot.minutesUntilStart ?? 0,
  });
}

// ============ 转换工具函数 ============

/** Product-time seam shared by the canonical Planner projection and the legacy renderer adapter. */
function plannerProductTimePort(host: ScheduleTimePort): PlannerProductTimePort {
  const time = host.getProductTime();
  return {
    combine: (date, hm) => time.input.combine(date, hm),
  };
}

/**
 * Temporary renderer compatibility seam until PLAN-4304 retires the custom
 * Day/Week/Month layout. Canonical ownership/revision/time truth stays on the
 * CalendarEventProjection; this only reshapes Schedule/Task facts for old UI.
 */
function projectionToCalendarEventItem(
  projection: CalendarEventProjection,
  host: ScheduleTimePort,
  conflictingSourceKeys: ReadonlySet<string> = new Set(),
  taskPlanId?: string,
): CalendarEventItem {
  const time = host.getProductTime();
  const startTime = projection.allDay
    ? Number(time.codec.startOfYmd(projection.start))
    : Number(projection.start);
  const endTime = projection.allDay
    ? Number(time.calendar.endOfDay(startTime))
    : Number(projection.end ?? startTime + 30 * 60_000);

  return {
    id: `${projection.sourceType}-${projection.sourceId}`,
    title: projection.title,
    startTime,
    endTime,
    displayMode: projection.allDay ? 'all-day' : 'timed',
    source: projection.sourceType,
    hasConflict: conflictingSourceKeys.has(plannerProjectionKey(projection)),
    originalId: projection.ownerCommandTarget.ownerId,
    sourceId: projection.sourceId,
    ownerCommandTarget: projection.ownerCommandTarget,
    ...(taskPlanId ? { taskPlanId } : {}),
    instanceStatus:
      projection.sourceType === 'task'
        ? (projection.displayMetadata.status as TaskOccurrenceStatus | undefined)
        : undefined,
  };
}

/** TaskOccurrence → legacy CalendarEventItem through the canonical PLAN-4302 projection. */
export function taskOccurrencesToEvents(
  instances: TaskOccurrenceClientDTO[],
  templates: TaskPlanClientDTO[],
  host: ScheduleTimePort,
): CalendarEventItem[] {
  const templateMap = new Map(templates.map((template) => [String(template.id), template]));
  const time = plannerProductTimePort(host);
  return instances.flatMap((instance) => {
    const projection = projectTaskOccurrence(
      instance,
      templateMap.get(String(instance.planId)),
      time,
    );
    return projection ? [projectionToCalendarEventItem(projection, host)] : [];
  });
}

// ============ Composable ============

/** Per-source read outcome surfaced to the capsule state matrix. */
export { type CalendarReadStatus, type CalendarSourceReadState } from './useCalendarOwnerState';
export function useCalendarView() {
  const state = useCalendarOwnerState();
  const {
    scheduleHost,
    schedule,
    task,
    plannerGoals,
    plannerRoutineOccurrences,
    identityScope,
    dataScope,
    windowStart,
    windowEnd,
    ...readState
  } = state;
  /**
   * Canonical owner-aware Planner read model. CalendarEntry, TaskOccurrence,
   * Goal dates and the current Routine occurrence marker feed are composed here;
   * raw Scheduler invocation persistence never enters this value. R4-2201B may
   * later replace the Routine marker source without changing Planner semantics.
   *
   * A read only becomes visible for the identity scope it was read under, so a
   * superseded identity response can never repaint another account's capsule.
   */
  const projections = computed<CalendarEventProjection[]>(() => {
    if (dataScope.value !== identityScope.value) return [];
    const entriesRaw = schedule.calendarEntries.value;
    const instancesRaw = task.instances.value;
    const templatesRaw = task.templates.value;
    const projected = projectPlannerReadModel({
      calendarEntries: Array.isArray(entriesRaw) ? entriesRaw : [],
      taskOccurrences: Array.isArray(instancesRaw) ? instancesRaw : [],
      taskPlans: Array.isArray(templatesRaw) ? templatesRaw : [],
      goals: plannerGoals.value,
      routineOccurrences: plannerRoutineOccurrences.value,
      time: plannerProductTimePort(scheduleHost),
    });
    // The shared stores hold every fetched window's facts; this instance only
    // renders its own window, so a narrow fetch elsewhere can neither wipe nor
    // leak into this view. An unset window (before the first fetchForRange)
    // keeps the unfiltered read model.
    const start = windowStart.value;
    const end = windowEnd.value;
    if (start <= 0 || end <= start) return projected;
    void scheduleHost.productTimeRevision.value;
    return projected.filter((projection) =>
      projectionOverlapsWindow(projection, start, end, scheduleHost),
    );
  });

  /** Pure cross-owner conflict read model. No owner projection stores conflict truth. */
  const conflicts = computed(() => derivePlannerConflicts(projections.value));
  const conflictingSourceKeys = computed(() => plannerConflictSourceKeys(conflicts.value));

  const taskPlanIdByOccurrenceId = computed(() => {
    const map = new Map<string, string>();
    for (const occurrence of task.instances.value ?? []) {
      map.set(String(occurrence.id), String(occurrence.planId));
    }
    return map;
  });

  /** Legacy custom-calendar view model, derived from canonical Schedule/Task projections. */
  const events = computed<CalendarEventItem[]>(() =>
    projections.value
      .filter(
        (event): event is Extract<CalendarEventProjection, { sourceType: 'schedule' | 'task' }> =>
          event.sourceType === 'schedule' || event.sourceType === 'task',
      )
      .map((projection) =>
        projectionToCalendarEventItem(
          projection,
          scheduleHost,
          conflictingSourceKeys.value,
          projection.sourceType === 'task'
            ? taskPlanIdByOccurrenceId.value.get(projection.sourceId)
            : undefined,
        ),
      )
      .sort((a, b) => a.startTime - b.startTime),
  );

  /**
   * Header capsule view model is owner-aware and consumes every canonical Planner
   * projection. Unlike the retired custom calendar seam, this intentionally includes
   * Goal and Routine markers so the quick workspace can navigate back to the owner.
   */
  const capsuleEvents = computed<CalendarEventItem[]>(() =>
    projections.value
      .map((projection) =>
        projectionToCalendarEventItem(
          projection,
          scheduleHost,
          conflictingSourceKeys.value,
          projection.sourceType === 'task'
            ? taskPlanIdByOccurrenceId.value.get(projection.sourceId)
            : undefined,
        ),
      )
      .sort((a, b) => a.startTime - b.startTime),
  );

  function getScheduleCapsuleSnapshot(nowMs: number = Date.now()): ScheduleCapsuleSnapshot {
    return resolveScheduleCapsule(capsuleEvents.value, nowMs, scheduleHost);
  }

  return {
    ...readState,
    windowStart,
    windowEnd,
    projections,
    conflicts,
    events,
    capsuleEvents,
    getScheduleCapsuleSnapshot,
  };
}
