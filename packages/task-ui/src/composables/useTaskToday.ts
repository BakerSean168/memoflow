import { computed, onActivated, onDeactivated, onScopeDispose, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import type { TaskPlanClientDTO } from '@memoflow/task-contracts';
import { unwrap } from '@memoflow/transport-contracts/result';
import { isTaskOccurrenceOnTodaySurface } from '../utils/task-occurrence-presentation';
import { useTaskOccurrences } from './useTaskOccurrences';
import { useTaskUiHost } from '../task-ui-host';

/** The badge and all Today lists must select the same product-day key. */
export function useTaskTodayRange() {
  const taskHost = useTaskUiHost();
  const operations = useTaskOccurrences();
  const instances = computed(() =>
    operations.instances.value.filter((occurrence) =>
      isTaskOccurrenceOnTodaySurface(occurrence, taskHost),
    ),
  );
  async function read(force = false) {
    const now = Date.now();
    await operations.fetchInstancesByDateRange(
      taskHost.startOfDayMs(now),
      taskHost.endOfDayMs(now),
      { force, includeOverdueOpen: true },
    );
  }
  return { instances, operations, read };
}

/** Canonical Today owner projection shared by Management, Home and Capsule. */
export function useTaskToday(isActive: () => boolean = () => true) {
  const taskHost = useTaskUiHost();
  const { t } = useI18n();
  const { operations, instances, read } = useTaskTodayRange();
  const resolveIdentityScope = taskHost.useServerStateIdentityScope();
  const runtime = taskHost.useServerStateRuntime();
  const taskService = taskHost.useStrictInject(taskHost.TASK_SERVICE_KEY, 'TaskService');
  const templates = ref<TaskPlanClientDTO[]>([]);
  const detailsLoading = ref(false);
  const detailsError = ref(false);
  const now = ref(Date.now());
  let requestGeneration = 0;
  let requestedPlans = new Set<string>();

  // Every mounted Today list must move to the new day key along with the
  // badge. Management also uses this clock to regroup rows as they fall due.
  let active = true;
  let timeChanged = false;
  function updateClock(resuming = false) {
    const previous = now.value;
    now.value = Date.now();
    if (!isActive()) return;
    const force = timeChanged || !taskHost.isSameDayMs(previous, now.value);
    timeChanged = false;
    // Reconcile missed invalidations and patches through the warm range on return.
    if (force || resuming) void load(force);
  }
  let tick = setInterval(updateClock, 60_000);
  onDeactivated(() => {
    active = false;
    clearInterval(tick);
    ++requestGeneration;
  });
  onActivated(() => {
    if (active) return;
    active = true;
    tick = setInterval(updateClock, 60_000);
    updateClock(true);
  });
  watch(taskHost.productTimeRevision, () => {
    timeChanged = true;
    if (active) updateClock();
  });

  watch(resolveIdentityScope, () => {
    ++requestGeneration;
    requestedPlans.clear();
    templates.value = [];
    detailsLoading.value = false;
    detailsError.value = false;
  });
  onScopeDispose(
    runtime.dispatcher.subscribe(({ target, identityScope }) => {
      if (
        active &&
        isActive() &&
        target === 'task-occurrence' &&
        identityScope === resolveIdentityScope()
      )
        void load();
    }),
  );
  onScopeDispose(() => {
    clearInterval(tick);
    ++requestGeneration;
  });
  async function load(force = false) {
    const request = ++requestGeneration;
    const identityScope = resolveIdentityScope();
    // Only surface loading on initial/empty fetch; background refreshes should not flicker the UI.
    if (templates.value.length === 0) detailsLoading.value = true;
    detailsError.value = false;
    try {
      await read(force);
      if (request !== requestGeneration || identityScope !== resolveIdentityScope()) return;
      const missingPlanIds = [...new Set(instances.value.map((row) => String(row.planId)))];
      // Read each referenced plan through its canonical identity-scoped detail key.
      const details = await Promise.all(
        missingPlanIds.map((planId) =>
          runtime.queryClient.fetchQuery({
            queryKey: taskHost.taskPlanQueryKeys.detail(identityScope, planId),
            staleTime: force ? 0 : taskHost.TASK_TEMPLATE_STALE_TIME_MS,
            queryFn: async () => unwrap(await taskService.getPlan(planId)),
          }),
        ),
      );
      if (request !== requestGeneration || identityScope !== resolveIdentityScope()) return;
      requestedPlans = new Set(missingPlanIds);
      templates.value = details;
    } catch {
      if (request === requestGeneration && identityScope === resolveIdentityScope())
        detailsError.value = true;
    } finally {
      if (request === requestGeneration && identityScope === resolveIdentityScope())
        detailsLoading.value = false;
    }
  }

  // A Planner drag can add an occurrence without a new Today fetch. Load
  // newly referenced details through their normal cache keys for mounted lists.
  watch([instances, detailsLoading], ([rows, loading]) => {
    if (!active || loading || detailsError.value || !isActive()) return;
    if (rows.some((row) => !requestedPlans.has(String(row.planId)))) void load();
  });

  return {
    now,
    operations,
    resolveIdentityScope,
    templates,
    instances,
    detailsLoading,
    detailsError,
    isLoading: computed(() => operations.rangeLoading.value || detailsLoading.value),
    error: computed(
      () =>
        operations.rangeError.value ??
        (detailsError.value ? t('task.error.loadTemplatesFailed') : null),
    ),
    load,
  };
}
