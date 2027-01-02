import { computed, onActivated, onDeactivated, onScopeDispose, ref, watch } from 'vue';
import { useSchedule } from './useSchedule';
import { useScheduleUiHost } from '../schedule-ui-host';
import type { GoalClientDTO } from '@memoflow/goal-contracts';
import { asInstant } from '@memoflow/time';
import { projectPlannerReadModel } from '../planner';
const PLANNER_GOAL_PAGE_SIZE = 100;
const PLANNER_TASK_PLAN_LIMIT = 200;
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

export function useCalendarOwnerState() {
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
    scheduleHost,
    schedule,
    task,
    plannerGoals,
    plannerRoutineOccurrences,
    identityScope,
    dataScope,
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
  };
}
