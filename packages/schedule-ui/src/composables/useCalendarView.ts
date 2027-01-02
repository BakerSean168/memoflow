/**
 * useCalendarView - 日历视图聚合 composable
 *
 * 将 CalendarEntry（schedule 模块）、Goal 和 TaskOccurrence 三个来源
 * 统一转换为内部 CalendarEventItem 类型后提供给日历组件渲染。
 */

import { computed, onActivated, onDeactivated, onScopeDispose, ref, watch } from 'vue';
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
import { useScheduleUiHost, type ScheduleTimePort } from '../schedule-ui-host';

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
export type CalendarReadStatus = 'idle' | 'ok' | 'error';

export interface CalendarSourceReadState {
  schedule: CalendarReadStatus;
  taskOccurrences: CalendarReadStatus;
  taskPlans: CalendarReadStatus;
  goals: CalendarReadStatus;
  routines: CalendarReadStatus;
}

const IDLE_SOURCE_READ_STATE: CalendarSourceReadState = {
  schedule: 'idle',
  taskOccurrences: 'idle',
  taskPlans: 'idle',
  goals: 'idle',
  routines: 'idle',
};

function isAccessDeniedError(error: unknown): boolean {
  const code = String((error as { code?: unknown } | null)?.code ?? '');
  return (
    code === 'UNAUTHORIZED' ||
    code === 'FORBIDDEN' ||
    code === 'EAG_UNAUTHORIZED' ||
    code === 'EAG_FORBIDDEN'
  );
}

export function useCalendarView() {
  const scheduleHost = useScheduleUiHost();
  const schedule = useSchedule();
  const task = scheduleHost.useTask();
  const goalService = scheduleHost.useStrictInject(scheduleHost.GOAL_SERVICE_KEY, 'GoalService');
  const routineService = scheduleHost.useStrictInject(
    scheduleHost.ROUTINE_SERVICE_KEY,
    'RoutineService',
  );
  const runtime = scheduleHost.useServerStateRuntime();
  const resolveIdentityScope = scheduleHost.useServerStateIdentityScope();
  const plannerGoals = ref<Parameters<typeof projectPlannerReadModel>[0]['goals']>([]);
  const plannerRoutineOccurrences = ref<
    Parameters<typeof projectPlannerReadModel>[0]['routineOccurrences']
  >([]);
  const plannerOwnerReadsLoading = ref(false);
  /** Last canonical owner-read failure; data stays visible while this is set. */
  const plannerOwnerReadsError = ref<string | null>(null);
  let ownerReadGeneration = 0;
  let goalReadGeneration = 0;
  let routineReadGeneration = 0;
  const ownerReads = new Set<symbol>();
  let readGeneration = 0;
  let active = true;
  let pendingRange: { start: number; end: number } | null = null;

  /**
   * Reactive identity scope. Fails closed while empty and lets the surface clear
   * copied owner facts before a new identity's data can be written back.
   */
  const identityScope = computed(() => resolveIdentityScope());
  /** Scope whose successful read currently backs `projections`; null while loading/switching. */
  const dataScope = ref<string | null>(null);
  const sourceReadState = ref<CalendarSourceReadState>({ ...IDLE_SOURCE_READ_STATE });
  const accessDenied = ref(false);
  const routineLimitReached = ref(false);
  const taskPlanLimitReached = ref(false);
  const sourceLimitReached = computed(
    () => routineLimitReached.value || taskPlanLimitReached.value,
  );
  const wholeDayWindow = ref(false);

  /** Currently displayed time window (set when calendar navigation changes) */
  const windowStart = ref<number>(0);
  const windowEnd = ref<number>(0);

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

  const isLoading = computed(
    () => schedule.isLoading.value || task.isLoading.value || plannerOwnerReadsLoading.value,
  );

  /** True once a read for the current identity scope produced facts or a cached snapshot. */
  const hasLoaded = computed(
    () => dataScope.value !== null && dataScope.value === identityScope.value,
  );
  const isRefreshing = computed(() => hasLoaded.value && isLoading.value);
  const hasReadError = computed(() =>
    Object.values(sourceReadState.value).some((status) => status === 'error'),
  );
  const partialFailure = computed(() => {
    const statuses = Object.values(sourceReadState.value);
    return statuses.includes('error') && statuses.includes('ok');
  });
  const noIdentity = computed(() => identityScope.value === '');

  function beginOwnerRead(): symbol {
    const read = Symbol();
    ownerReads.add(read);
    plannerOwnerReadsLoading.value = true;
    return read;
  }

  function endOwnerRead(read: symbol): void {
    ownerReads.delete(read);
    plannerOwnerReadsLoading.value = ownerReads.size > 0;
  }

  function toPlannerRoutineOccurrences(
    occurrences: Awaited<ReturnType<typeof scheduleHost.fetchRoutineUpcomingCached>>,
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
      queryKey: scheduleHost.plannerOwnerQueryKeys.goals(identityScope),
      staleTime: force ? 0 : scheduleHost.PLANNER_OWNER_STALE_TIME_MS,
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

  interface PlannerOwnerReadOutcome {
    goalsError: unknown;
    routinesError: unknown;
    routineCount: number;
    goalsSuperseded: boolean;
    routinesSuperseded: boolean;
  }

  async function fetchPlannerOwnerMarkers(
    startTime: number,
    endTime: number,
    force = false,
  ): Promise<PlannerOwnerReadOutcome> {
    const generation = ++ownerReadGeneration;
    const goalsGeneration = ++goalReadGeneration;
    const routinesGeneration = ++routineReadGeneration;
    const identityScopeAtRead = resolveIdentityScope();
    const read = beginOwnerRead();
    try {
      const [goalsResult, routinesResult] = await Promise.allSettled([
        fetchPlannerGoals(force, identityScopeAtRead),
        scheduleHost.fetchRoutineUpcomingCached({
          queryClient: runtime.queryClient,
          identityScope: identityScopeAtRead,
          service: routineService,
          start: startTime,
          end: endTime,
          limit: 500,
          force,
        }),
      ]);

      // A superseded read must never overwrite the newer range/revision.
      if (generation !== ownerReadGeneration) {
        return {
          goalsError: null,
          routinesError: null,
          routineCount: plannerRoutineOccurrences.value.length,
          goalsSuperseded: true,
          routinesSuperseded: true,
        };
      }

      const goalsSuperseded = goalsGeneration !== goalReadGeneration;
      const routinesSuperseded = routinesGeneration !== routineReadGeneration;
      const goalsError =
        !goalsSuperseded && goalsResult.status === 'rejected' ? goalsResult.reason : null;
      const routinesError =
        !routinesSuperseded && routinesResult.status === 'rejected' ? routinesResult.reason : null;
      // Keep the previous source facts on failure; a successful empty result is authoritative.
      if (!goalsSuperseded && goalsResult.status === 'fulfilled')
        plannerGoals.value = goalsResult.value;
      if (!routinesSuperseded && routinesResult.status === 'fulfilled') {
        plannerRoutineOccurrences.value = toPlannerRoutineOccurrences(routinesResult.value);
      }
      plannerOwnerReadsError.value =
        goalsError != null || routinesError != null
          ? 'Planner canonical marker refresh failed'
          : null;
      return {
        goalsError,
        routinesError,
        routineCount:
          !routinesSuperseded && routinesResult.status === 'fulfilled'
            ? routinesResult.value.length
            : plannerRoutineOccurrences.value.length,
        goalsSuperseded,
        routinesSuperseded,
      };
    } finally {
      endOwnerRead(read);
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
    const generation = ownerReadGeneration;
    const sourceGeneration = ++routineReadGeneration;
    const read = beginOwnerRead();
    try {
      const occurrences = await scheduleHost.fetchRoutineUpcomingCached({
        queryClient: runtime.queryClient,
        identityScope: resolveIdentityScope(),
        service: routineService,
        start: windowStart.value,
        end: windowEnd.value,
        limit: 500,
        force: true,
      });
      if (generation !== ownerReadGeneration || sourceGeneration !== routineReadGeneration) return;
      plannerRoutineOccurrences.value = toPlannerRoutineOccurrences(occurrences);
      plannerOwnerReadsError.value = null;
      sourceReadState.value = { ...sourceReadState.value, routines: 'ok' };
      routineLimitReached.value = occurrences.length >= 500;
    } catch (cause) {
      if (generation !== ownerReadGeneration || sourceGeneration !== routineReadGeneration) return;
      // Keep the last projection visible and surface the failure to the surface.
      plannerOwnerReadsError.value =
        cause instanceof Error ? cause.message : 'Planner canonical marker refresh failed';
      sourceReadState.value = { ...sourceReadState.value, routines: 'error' };
      if (isAccessDeniedError(cause)) accessDenied.value = true;
    } finally {
      endOwnerRead(read);
    }
  }

  /**
   * Controlled refresh for an already-mounted Planner: a Goal mutation/sync
   * invalidated the owner facts, so re-read the date markers instead of
   * keeping the copied list until the window changes.
   */
  async function refreshPlannerGoalMarkers(): Promise<void> {
    if (windowStart.value <= 0 || windowEnd.value <= 0) return;
    const generation = ownerReadGeneration;
    const sourceGeneration = ++goalReadGeneration;
    const read = beginOwnerRead();
    try {
      const goals = await fetchPlannerGoals(true, resolveIdentityScope());
      if (generation !== ownerReadGeneration || sourceGeneration !== goalReadGeneration) return;
      plannerGoals.value = goals;
      plannerOwnerReadsError.value = null;
      sourceReadState.value = { ...sourceReadState.value, goals: 'ok' };
    } catch (cause) {
      if (generation !== ownerReadGeneration || sourceGeneration !== goalReadGeneration) return;
      plannerOwnerReadsError.value =
        cause instanceof Error ? cause.message : 'Planner canonical marker refresh failed';
      sourceReadState.value = { ...sourceReadState.value, goals: 'error' };
      if (isAccessDeniedError(cause)) accessDenied.value = true;
    } finally {
      endOwnerRead(read);
    }
  }

  function hasCachedRead(scope: string): boolean {
    return (
      runtime.queryClient.getQueryData(scheduleHost.scheduleCalendarQueryKeys.entries(scope)) !==
        undefined ||
      runtime.queryClient.getQueryData(scheduleHost.plannerOwnerQueryKeys.goals(scope)) !==
        undefined
    );
  }

  function resetScopeState(): void {
    pendingRange = null;
    readGeneration += 1;
    ownerReadGeneration += 1;
    ownerReads.clear();
    plannerOwnerReadsLoading.value = false;
    plannerOwnerReadsError.value = null;
    plannerGoals.value = [];
    plannerRoutineOccurrences.value = [];
    sourceReadState.value = { ...IDLE_SOURCE_READ_STATE };
    accessDenied.value = false;
    routineLimitReached.value = false;
    taskPlanLimitReached.value = false;
    dataScope.value = null;
    wholeDayWindow.value = false;
    windowStart.value = 0;
    windowEnd.value = 0;
  }

  /** Fetch all owner facts for the given Planner time window. */
  async function fetchForRange(
    startTime: number,
    endTime: number,
    options: { force?: boolean } = {},
  ) {
    if (!active) {
      pendingRange = { start: startTime, end: endTime };
      return;
    }
    const generation = ++readGeneration;
    const scopeAtRead = identityScope.value;
    windowStart.value = startTime;
    windowEnd.value = endTime;
    wholeDayWindow.value =
      startTime === scheduleHost.startOfDayMs(startTime) &&
      endTime === scheduleHost.endOfDayMs(startTime);

    // Fail closed without an identity: no cache is read or written for the empty scope.
    if (!scopeAtRead) {
      sourceReadState.value = { ...IDLE_SOURCE_READ_STATE };
      dataScope.value = null;
      accessDenied.value = false;
      return;
    }

    const hadCache = hasLoaded.value || hasCachedRead(scopeAtRead);
    // A cached snapshot stays visible while its refresh is in flight.
    if (hadCache) dataScope.value = scopeAtRead;
    const [ownerRead] = await Promise.all([
      fetchPlannerOwnerMarkers(startTime, endTime, options.force),
      schedule.fetchCalendarEntries(startTime, endTime, options),
      task.fetchInstancesByDateRange(startTime, endTime, options),
      task.fetchTemplates({ page: 1, limit: PLANNER_TASK_PLAN_LIMIT }),
    ]);

    // Stale window/identity responses never write back.
    if (generation !== readGeneration || scopeAtRead !== identityScope.value) return;

    const scheduleQueryError =
      runtime.queryClient.getQueryState(scheduleHost.scheduleCalendarQueryKeys.entries(scopeAtRead))
        ?.error ?? null;
    const scheduleStoreError = (schedule as { error?: { value: string | null } }).error?.value;
    const taskError = (task as { error?: { value: unknown } }).error?.value ?? null;
    const scheduleFailed = scheduleQueryError != null || scheduleStoreError != null;
    const taskFailed = taskError != null;
    const previous = sourceReadState.value;
    sourceReadState.value = {
      schedule: scheduleFailed ? 'error' : 'ok',
      taskOccurrences: taskFailed ? 'error' : 'ok',
      taskPlans: taskFailed ? 'error' : 'ok',
      goals: ownerRead.goalsSuperseded
        ? previous.goals
        : ownerRead.goalsError != null
          ? 'error'
          : 'ok',
      routines: ownerRead.routinesSuperseded
        ? previous.routines
        : ownerRead.routinesError != null
          ? 'error'
          : 'ok',
    };
    accessDenied.value = [
      scheduleQueryError,
      taskError,
      ownerRead.goalsError,
      ownerRead.routinesError,
    ].some(isAccessDeniedError);

    const taskPlanCount = task.templates.value?.length ?? 0;
    taskPlanLimitReached.value = taskPlanCount >= PLANNER_TASK_PLAN_LIMIT;
    routineLimitReached.value = ownerRead.routineCount >= 500;

    const statuses = Object.values(sourceReadState.value);
    if (statuses.includes('ok') || hadCache) dataScope.value = scopeAtRead;

    if (options.force && (ownerRead.goalsError != null || ownerRead.routinesError != null)) {
      throw new Error('Planner canonical marker refresh failed');
    }
  }

  /** Retry the currently displayed range (or today) through a forced owner read. */
  async function retryCurrentRange(nowMs: number = Date.now()): Promise<void> {
    const start = windowStart.value > 0 ? windowStart.value : scheduleHost.startOfDayMs(nowMs);
    const end = windowEnd.value > 0 ? windowEnd.value : scheduleHost.endOfDayMs(nowMs);
    await fetchForRange(start, end, { force: true });
  }

  /** Ensure today's events are loaded (shell capsule). */
  async function ensureTodayLoaded(nowMs: number = Date.now()) {
    const start = scheduleHost.startOfDayMs(nowMs);
    const end = scheduleHost.endOfDayMs(nowMs);
    // Avoid refetch thrash if window already covers today.
    if (windowStart.value <= start && windowEnd.value >= end && windowEnd.value > 0) {
      return;
    }
    await fetchForRange(start, end);
  }

  function getScheduleCapsuleSnapshot(nowMs: number = Date.now()): ScheduleCapsuleSnapshot {
    return resolveScheduleCapsule(capsuleEvents.value, nowMs, scheduleHost);
  }

  onDeactivated(() => {
    active = false;
  });
  onActivated(() => {
    active = true;
    if (!pendingRange) return;
    const { start, end } = pendingRange;
    pendingRange = null;
    void fetchForRange(start, end);
  });

  // Mounted Planner/capsule consumers re-read the current range through the same authority
  // that invalidated it; identity-scoped events for other accounts are ignored.
  const stopOwnerInvalidation = runtime.dispatcher.subscribe((event) => {
    if (event.identityScope !== resolveIdentityScope()) return;
    const start = windowStart.value;
    const end = windowEnd.value;
    if (end <= start) return;
    if (!active) {
      // The dispatcher invalidates shared queries even while this view is cached.
      if (
        ['schedule-calendar', 'task-occurrence', 'routine-upcoming', 'goal-home'].includes(
          event.target,
        )
      ) {
        pendingRange ??= { start, end };
      }
      return;
    }
    // A clock tick is not an invalidation: keep the displayed day/week and
    // re-read only the stale owner. Plan lists already have an active observer.
    if (event.target === 'schedule-calendar') void schedule.fetchCalendarEntries(start, end);
    else if (event.target === 'task-occurrence') void task.fetchInstancesByDateRange(start, end);
    else if (event.target === 'routine-upcoming') void refreshPlannerRoutineMarkers();
    else if (event.target === 'goal-home') void refreshPlannerGoalMarkers();
  });
  onScopeDispose(() => {
    active = false;
    stopOwnerInvalidation();
    ++readGeneration;
    ++ownerReadGeneration;
  });

  // Identity switch: drop copied owner facts immediately; a late response from the
  // previous identity cannot pass the scope guard in `fetchForRange`.
  watch(identityScope, (next, previous) => {
    if (previous === undefined) return;
    resetScopeState();
    if (!next) return;
    void fetchForRange(scheduleHost.startOfDayMs(Date.now()), scheduleHost.endOfDayMs(Date.now()));
  });

  // Session date/time-zone change: rebuild a whole-day window instead of reusing
  // yesterday's cached range as today's.
  watch(
    () => scheduleHost.productTimeRevision.value,
    () => {
      if (!hasLoaded.value || !wholeDayWindow.value) return;
      const start = scheduleHost.startOfDayMs(Date.now());
      const end = scheduleHost.endOfDayMs(Date.now());
      if (start === windowStart.value && end === windowEnd.value) return;
      dataScope.value = null;
      void fetchForRange(start, end, { force: true });
    },
  );

  return {
    projections,
    conflicts,
    events,
    capsuleEvents,
    isLoading,
    ownerReadError: plannerOwnerReadsError,
    sourceReadState,
    hasLoaded,
    isRefreshing,
    hasReadError,
    partialFailure,
    accessDenied,
    noIdentity,
    sourceLimitReached,
    windowStart,
    windowEnd,
    fetchForRange,
    ensureTodayLoaded,
    retryCurrentRange,
    getScheduleCapsuleSnapshot,
  };
}
