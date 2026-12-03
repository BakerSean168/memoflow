/**
 * useCalendarView - 日历视图聚合 composable
 *
 * 将 CalendarEntry（schedule 模块）、Goal 和 TaskOccurrence 三个来源
 * 统一转换为内部 CalendarEventItem 类型后提供给日历组件渲染。
 */

import { computed, onScopeDispose, ref } from 'vue';
import { useSchedule } from './useSchedule';
import type { GoalClientDTO } from '@memoflow/goal-contracts';
import type {
  TaskOccurrenceClientDTO,
  TaskOccurrenceStatus,
  TaskPlanClientDTO,
} from '@memoflow/task-contracts';
import type { CalendarEventProjection } from '@memoflow/schedule-contracts';
import { asInstant } from '@memoflow/time';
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
import { scheduleUiHost } from '../schedule-ui-host';

const PLANNER_GOAL_PAGE_SIZE = 100;
const PLANNER_TASK_PLAN_LIMIT = 200;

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
export function toLocalDateKey(value: Date | number): string {
  void scheduleUiHost.productTimeRevision.value;
  const instant = typeof value === 'number' ? value : value.getTime();
  return String(scheduleUiHost.getProductTime().calendar.toYmd(instant));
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
export function formatCapsuleTime(ms: number): string {
  void scheduleUiHost.productTimeRevision.value;
  return scheduleUiHost.getProductTime().format.hm(ms);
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
  nowMs: number = Date.now(),
): ScheduleCapsuleGroup[] {
  const today = toLocalDateKey(nowMs);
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

export function formatScheduleCapsuleLabel(
  snapshot: ScheduleCapsuleSnapshot,
  t: (key: string, params?: Record<string, unknown>) => string,
): string | null {
  if (snapshot.kind === 'empty' || !snapshot.event) return null;
  const event = snapshot.event;
  if (snapshot.kind === 'current') {
    if (event.displayMode === 'all-day') {
      return t('shell.schedule.currentAllDay', { title: event.title });
    }
    return t('shell.schedule.current', {
      start: formatCapsuleTime(event.startTime),
      end: formatCapsuleTime(event.endTime),
      title: event.title,
    });
  }
  return t('shell.schedule.upcoming', {
    start: formatCapsuleTime(event.startTime),
    title: event.title,
    minutes: snapshot.minutesUntilStart ?? 0,
  });
}

// ============ 转换工具函数 ============

/** Product-time seam shared by the canonical Planner projection and the legacy renderer adapter. */
function plannerProductTimePort(): PlannerProductTimePort {
  const time = scheduleUiHost.getProductTime();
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
  conflictingSourceKeys: ReadonlySet<string> = new Set(),
  taskPlanId?: string,
): CalendarEventItem {
  const time = scheduleUiHost.getProductTime();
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
): CalendarEventItem[] {
  const templateMap = new Map(templates.map((template) => [String(template.id), template]));
  const time = plannerProductTimePort();
  return instances.flatMap((instance) => {
    const projection = projectTaskOccurrence(
      instance,
      templateMap.get(String(instance.planId)),
      time,
    );
    return projection ? [projectionToCalendarEventItem(projection)] : [];
  });
}

// ============ Composable ============

export function useCalendarView() {
  const schedule = useSchedule();
  const task = scheduleUiHost.useTask();
  const goalService = scheduleUiHost.useStrictInject(
    scheduleUiHost.GOAL_SERVICE_KEY,
    'GoalService',
  );
  const routineService = scheduleUiHost.useStrictInject(
    scheduleUiHost.ROUTINE_SERVICE_KEY,
    'RoutineService',
  );
  const runtime = scheduleUiHost.useServerStateRuntime();
  const resolveIdentityScope = scheduleUiHost.useServerStateIdentityScope();
  const plannerGoals = ref<Parameters<typeof projectPlannerReadModel>[0]['goals']>([]);
  const plannerRoutineOccurrences = ref<
    Parameters<typeof projectPlannerReadModel>[0]['routineOccurrences']
  >([]);
  const plannerOwnerReadsLoading = ref(false);
  /** Last canonical owner-read failure; data stays visible while this is set. */
  const plannerOwnerReadsError = ref<string | null>(null);
  let ownerReadGeneration = 0;
  let ownerReadPending = 0;

  /** Currently displayed time window (set when calendar navigation changes) */
  const windowStart = ref<number>(0);
  const windowEnd = ref<number>(0);

  /**
   * Canonical owner-aware Planner read model. CalendarEntry, TaskOccurrence,
   * Goal dates and the current Routine occurrence marker feed are composed here;
   * raw Scheduler invocation persistence never enters this value. R4-2201B may
   * later replace the Routine marker source without changing Planner semantics.
   */
  const projections = computed<CalendarEventProjection[]>(() => {
    const entriesRaw = schedule.calendarEntries.value;
    const instancesRaw = task.instances.value;
    const templatesRaw = task.templates.value;
    return projectPlannerReadModel({
      calendarEntries: Array.isArray(entriesRaw) ? entriesRaw : [],
      taskOccurrences: Array.isArray(instancesRaw) ? instancesRaw : [],
      taskPlans: Array.isArray(templatesRaw) ? templatesRaw : [],
      goals: plannerGoals.value,
      routineOccurrences: plannerRoutineOccurrences.value,
      time: plannerProductTimePort(),
    });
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
          conflictingSourceKeys.value,
          projection.sourceType === 'task'
            ? taskPlanIdByOccurrenceId.value.get(projection.sourceId)
            : undefined,
        ),
      )
      .sort((a, b) => a.startTime - b.startTime),
  );

  const isLoading = computed(
    () => schedule.isLoading.value || task.isLoading.value || plannerOwnerReadsLoading.value,
  );

  function beginOwnerRead(): void {
    ownerReadPending += 1;
    plannerOwnerReadsLoading.value = true;
  }

  function endOwnerRead(): void {
    ownerReadPending = Math.max(0, ownerReadPending - 1);
    plannerOwnerReadsLoading.value = ownerReadPending > 0;
  }

  function toPlannerRoutineOccurrences(
    occurrences: Awaited<ReturnType<typeof scheduleUiHost.fetchRoutineUpcomingCached>>,
  ) {
    return occurrences.map((occurrence) => ({
      identityId: occurrence.identityId,
      routineId: occurrence.routineId,
      occurrenceKey: occurrence.occurrenceKey,
      title: occurrence.title,
      subtitle: occurrence.description,
      occurrenceAt: asInstant(occurrence.occurrenceAt),
      endAt: occurrence.endAt == null ? null : asInstant(occurrence.endAt),
      revision: occurrence.revision,
      editable: false,
    }));
  }

  function fetchPlannerGoals(force: boolean, identityScope: string) {
    return runtime.queryClient.fetchQuery<GoalClientDTO[]>({
      queryKey: scheduleUiHost.plannerOwnerQueryKeys.goals(identityScope),
      staleTime: force ? 0 : scheduleUiHost.PLANNER_OWNER_STALE_TIME_MS,
      queryFn: async () => {
        const collectedGoals: GoalClientDTO[] = [];
        let page = 1;
        let hasMore = true;

        while (hasMore) {
          const goalResult = await goalService.listGoals({
            systemView: 'all',
            page,
            pageSize: PLANNER_GOAL_PAGE_SIZE,
          });
          if (!goalResult.ok) throw goalResult.error;
          collectedGoals.push(...goalResult.data.goals);
          hasMore = Boolean(goalResult.data.pagination?.hasMore);
          page += 1;
        }

        return collectedGoals;
      },
    });
  }

  async function fetchPlannerOwnerMarkers(startTime: number, endTime: number, force = false) {
    const generation = ++ownerReadGeneration;
    const identityScope = resolveIdentityScope();
    beginOwnerRead();
    try {
      const [goalsResult, routinesResult] = await Promise.allSettled([
        fetchPlannerGoals(force, identityScope),
        scheduleUiHost.fetchRoutineUpcomingCached({
          queryClient: runtime.queryClient,
          identityScope,
          service: routineService,
          start: startTime,
          end: endTime,
          limit: 500,
          force,
        }),
      ]);

      // A superseded read must never overwrite the newer range/revision.
      if (generation !== ownerReadGeneration) return;

      plannerGoals.value =
        goalsResult.status === 'fulfilled' ? goalsResult.value : force ? plannerGoals.value : [];
      plannerRoutineOccurrences.value =
        routinesResult.status === 'fulfilled'
          ? toPlannerRoutineOccurrences(routinesResult.value)
          : force
            ? plannerRoutineOccurrences.value
            : [];
      const failed = goalsResult.status === 'rejected' || routinesResult.status === 'rejected';
      plannerOwnerReadsError.value = failed ? 'Planner canonical marker refresh failed' : null;
      if (force && failed) {
        throw new Error('Planner canonical marker refresh failed');
      }
    } finally {
      endOwnerRead();
    }
  }

  /**
   * Controlled refresh for an already-mounted Planner: the Routine owner mutation
   * authority invalidated this identity's projection, so re-read the current range.
   * Non-active ranges stay invalidated and re-read on their next entry.
   * 已挂载 Planner 的受控刷新：Routine owner 失效后只重读当前 range；非活跃范围保持
   * invalidated，下次进入时再读新数据。
   */
  async function refreshPlannerRoutineMarkers(): Promise<void> {
    if (windowStart.value <= 0 || windowEnd.value <= 0) return;
    const generation = ++ownerReadGeneration;
    beginOwnerRead();
    try {
      const occurrences = await scheduleUiHost.fetchRoutineUpcomingCached({
        queryClient: runtime.queryClient,
        identityScope: resolveIdentityScope(),
        service: routineService,
        start: windowStart.value,
        end: windowEnd.value,
        limit: 500,
        force: true,
      });
      if (generation !== ownerReadGeneration) return;
      plannerRoutineOccurrences.value = toPlannerRoutineOccurrences(occurrences);
      plannerOwnerReadsError.value = null;
    } catch (cause) {
      if (generation !== ownerReadGeneration) return;
      // Keep the last projection visible and surface the failure to the surface.
      plannerOwnerReadsError.value =
        cause instanceof Error ? cause.message : 'Planner canonical marker refresh failed';
    } finally {
      endOwnerRead();
    }
  }

  /** Fetch all owner facts for the given Planner time window. */
  async function fetchForRange(
    startTime: number,
    endTime: number,
    options: { force?: boolean } = {},
  ) {
    windowStart.value = startTime;
    windowEnd.value = endTime;

    await Promise.all([
      schedule.fetchCalendarEntries(startTime, endTime, options),
      task.fetchInstancesByDateRange(startTime, endTime, options),
      task.fetchTemplates({ page: 1, limit: PLANNER_TASK_PLAN_LIMIT }),
      fetchPlannerOwnerMarkers(startTime, endTime, options.force),
    ]);
  }

  /** Ensure today's events are loaded (shell capsule). */
  async function ensureTodayLoaded(nowMs: number = Date.now()) {
    const start = scheduleUiHost.startOfDayMs(nowMs);
    const end = scheduleUiHost.endOfDayMs(nowMs);
    // Avoid refetch thrash if window already covers today.
    if (windowStart.value <= start && windowEnd.value >= end && windowEnd.value > 0) {
      return;
    }
    await fetchForRange(start, end);
  }

  function getScheduleCapsuleSnapshot(nowMs: number = Date.now()): ScheduleCapsuleSnapshot {
    return resolveScheduleCapsule(capsuleEvents.value, nowMs);
  }

  // Mounted Planner/capsule consumers re-read the current range through the same authority
  // that invalidated it; identity-scoped events for other accounts are ignored.
  const stopRoutineInvalidation = runtime.dispatcher.subscribe((event) => {
    if (event.target !== 'routine-upcoming') return;
    if (event.identityScope !== resolveIdentityScope()) return;
    void refreshPlannerRoutineMarkers();
  });
  onScopeDispose(stopRoutineInvalidation);

  return {
    projections,
    conflicts,
    events,
    capsuleEvents,
    isLoading,
    ownerReadError: plannerOwnerReadsError,
    windowStart,
    windowEnd,
    fetchForRange,
    ensureTodayLoaded,
    getScheduleCapsuleSnapshot,
  };
}
