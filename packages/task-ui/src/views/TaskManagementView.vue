<template>
  <div
    class="task-management-view relative isolate flex h-full min-h-0 flex-col overflow-hidden bg-background"
    data-testid="task-management-view"
  >
    <TaskPageToolbar
      :inert="showDialog || showQuickTaskDialog"
      :active-surface="activeSurface"
      :visible-item-count="visibleItemCount"
      :occurrence-status-filter="occurrenceStatusFilter"
      :plan-state-filter="planStateFilter"
      :label-filter-ids="labelFilterIds"
      :label-options="availableLabels"
      :occurrence-sort="occurrenceSort"
      :goal-scope-label="goalScopeLabel"
      @update:active-surface="activeSurface = $event"
      @update:occurrence-status-filter="occurrenceStatusFilter = $event"
      @update:plan-state-filter="planStateFilter = $event"
      @update:label-filter-ids="labelFilterIds = $event"
      @update:occurrence-sort="occurrenceSort = $event"
      @clear-goal-scope="clearGoalScope"
      @create-task="openCreateDialog"
    />

    <main
      :inert="showDialog || showQuickTaskDialog"
      class="flex min-h-0 flex-1 flex-col overflow-y-auto [overflow-anchor:none] scrollbar-gutter-stable px-3 py-3 @md/panel:px-5 @md/panel:py-4"
      data-scroll-host="task-management"
      data-testid="task-management-scroll-host"
    >
      <div class="flex w-full flex-col">
        <div
          v-if="
            isLoading &&
            (activeSurface === 'plans'
              ? filteredPlans.length === 0
              : visibleOccurrences.length === 0)
          "
          class="flex min-h-64 items-center justify-center text-sm text-muted-foreground"
          data-testid="task-loading-state"
        >
          <Loader2 class="mr-2 h-5 w-5 animate-spin" />
          {{ t('task.status.loading') }}
        </div>

        <div
          v-else-if="
            loadError &&
            (activeSurface === 'plans'
              ? filteredPlans.length === 0
              : visibleOccurrences.length === 0)
          "
          class="flex min-h-64 flex-col items-center justify-center rounded-xl border border-destructive/30 bg-destructive/5 px-6 text-center"
          data-testid="task-error-state"
        >
          <CircleAlert class="mb-3 h-7 w-7 text-destructive" />
          <h2 class="font-semibold">{{ t('task.error.loadFailedTitle') }}</h2>
          <p class="mt-1 max-w-lg text-sm text-muted-foreground">
            {{ t('task.error.loadFailedDescription') }}
          </p>
          <Button class="mt-4" size="sm" variant="outline" @click="reloadSurface">
            <RefreshCw class="mr-2 h-4 w-4" />
            {{ t('task.action.retry') }}
          </Button>
        </div>

        <template v-else-if="activeSurface === 'plans'">
          <div
            v-if="filteredPlans.length"
            v-keyboard-list="{ selectable: true }"
            data-testid="task-plan-list"
          >
            <div
              class="hidden grid-cols-[minmax(0,1fr)_11rem_8rem_10rem] items-center gap-x-6 border-b border-[hsl(var(--border-subtle))] px-3 py-2 pr-12 text-[11px] font-medium text-muted-foreground @2xl/panel:grid"
              data-testid="task-plan-list-column-header"
            >
              <span>{{ t('task.management.planColumn') }}</span>
              <span>{{ t('task.management.scheduleColumn') }}</span>
              <span>{{ t('task.management.goalColumn') }}</span>
              <div class="grid grid-cols-[2.5rem_5rem] items-center gap-2">
                <span class="text-right">{{ t('task.management.progressColumn') }}</span>
                <span aria-hidden="true" />
              </div>
            </div>
            <TaskPlanRow
              v-for="template in filteredPlans"
              :key="template.id"
              :plan="template"
              :goal-name="goalNameForPlan(template.id)"
              @view="openTaskDetail(template.id)"
              @abandon="abandon(template.id)"
              @delete="remove(template)"
            />
          </div>
          <AppEmptyState
            v-else
            :icon="ListChecks"
            :title="t('task.management.emptyPlans')"
            :description="t('task.management.emptyPlansDescription')"
            testid="task-plans-empty-state"
          />
          <div
            v-if="planTotal > 100 || planPage > 1"
            class="mt-4 flex items-center justify-end gap-3"
            data-testid="task-plan-pagination"
          >
            <Button variant="outline" size="sm" :disabled="planPage <= 1" @click="planPage--">
              {{ t('task.management.previousPage') }}
            </Button>
            <span class="text-sm tabular-nums"
              >{{ planPage }} / {{ Math.max(1, Math.ceil(planTotal / 100)) }}</span
            >
            <Button
              variant="outline"
              size="sm"
              :disabled="planPage * 100 >= planTotal"
              @click="planPage++"
            >
              {{ t('task.management.nextPage') }}
            </Button>
          </div>
        </template>

        <template v-else>
          <div
            v-if="visibleOccurrences.length"
            class="space-y-4"
            v-keyboard-list="{ selectable: true }"
            data-testid="task-occurrence-list"
          >
            <section
              v-for="group in occurrenceGroups"
              :key="group.key"
              :data-testid="`task-occurrence-group-${group.key}`"
            >
              <Button
                type="button"
                variant="ghost"
                class="flex h-auto w-full items-center justify-start gap-2 rounded-none border-b border-[hsl(var(--border-subtle))] px-1 pb-2 text-left text-xs font-medium text-muted-foreground transition-colors hover:bg-transparent hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                :aria-expanded="isGroupExpanded(group.key)"
                :aria-controls="`task-occurrence-group-${group.key}-content`"
                :data-testid="`task-occurrence-group-${group.key}-toggle`"
                @click="toggleGroup(group.key)"
              >
                <ChevronRight
                  class="size-3 shrink-0 transition-transform duration-150"
                  :class="{ 'rotate-90': isGroupExpanded(group.key) }"
                  aria-hidden="true"
                />
                <span>{{ group.label }}</span>
                <span class="text-[11px] tabular-nums text-muted-foreground/80">
                  {{ group.occurrences.length }}
                </span>
              </Button>
              <div :id="`task-occurrence-group-${group.key}-content`">
                <div
                  v-if="isGroupExpanded(group.key)"
                  class="border-b border-[hsl(var(--border-subtle))]"
                >
                  <TaskOccurrenceRow
                    v-for="occurrence in group.occurrences"
                    :key="occurrence.id"
                    :occurrence="occurrence"
                    :template="templateById.get(String(occurrence.planId))!"
                    :goal-name="goalNameForPlan(String(occurrence.planId))"
                    :busy="busyOccurrenceId === String(occurrence.id)"
                    :completion-phase="completionTransition.getPhase(String(occurrence.id))"
                    :inspect="true"
                    @inspect="openOccurrenceInspect"
                    @complete="completeOccurrence"
                    @uncomplete="uncompleteOccurrence"
                    @missed="markOccurrenceMissed"
                    @skip="skipOccurrence"
                    @checklist-change="setOccurrenceChecklistItem"
                  />
                </div>
              </div>
            </section>
          </div>
          <AppEmptyState
            v-else
            :icon="CalendarCheck2"
            :title="t('task.management.emptyToday')"
            :description="t('task.management.emptyOccurrenceDescription')"
            testid="task-occurrences-empty-state"
          />
        </template>
      </div>
    </main>

    <TaskOccurrenceInspectDialog
      v-if="selectedOccurrence"
      :model-value="true"
      :occurrence="selectedOccurrence"
      :plan-name="selectedPlanName"
      :busy="busyOccurrenceId === String(selectedOccurrence.id)"
      @update:model-value="!$event && (selectedOccurrence = null)"
      @view-plan="openTaskDetail"
      @complete="updateInspectedOccurrence(completeOccurrence($event))"
      @uncomplete="updateInspectedOccurrence(uncompleteOccurrence($event))"
      @missed="updateInspectedOccurrence(markOccurrenceMissed($event))"
      @skip="updateInspectedOccurrence(skipOccurrence($event))"
      @checklist-change="
        (id, definitionId, completed, version) =>
          updateInspectedOccurrence(
            setOccurrenceChecklistItem(id, definitionId, completed, version),
          )
      "
    />

    <QuickTaskDialog
      v-model="showQuickTaskDialog"
      presentation="panel"
      :saving="isSaving"
      :submit-error="quickSubmitError"
      @dirty-change="quickCreateDirty = $event"
      @save="handleQuickSubmit"
      @cancel="closeQuickTaskDialog"
    />

    <TaskPlanDialog
      v-model="showDialog"
      presentation="panel"
      mode="create"
      :template="null"
      :saving="isSaving"
      :initial-goal-binding="createInitialGoalBinding"
      :submit-owner="handleSubmit"
      @save="handleSubmit"
      @dirty-change="fullCreateDirty = $event"
      @busy-change="fullCreateBusy = $event"
      @session-change="handleSessionChange"
      @cancel="closeDialog"
    />
    <TaskCompletionMeasurementDialog
      :coordinator="actionCoordinator"
      @completed="applyMeasuredCompletion"
    />
  </div>
</template>

<script setup lang="ts">
import { buildTaskPlanCreateRequest } from '../utils/task-plan-create-request';

import {
  computed,
  nextTick,
  onMounted,
  onActivated,
  onDeactivated,
  onBeforeUnmount,
  ref,
  watch,
} from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useI18n } from 'vue-i18n';
import {
  Button,
  DEFAULT_LIST_AUTO_ANIMATE_OPTIONS,
  useConfirm,
  vAutoAnimate,
} from '@memoflow/ui-vue-shadcn';
import {
  CalendarCheck2,
  ChevronRight,
  CircleAlert,
  ListChecks,
  Loader2,
  RefreshCw,
} from '@lucide/vue';
import type { TaskOccurrenceClientDTO } from '@memoflow/task-contracts';
import TaskOccurrenceInspectDialog from '../components/dialogs/TaskOccurrenceInspectDialog.vue';
import TaskOccurrenceRow from '../components/TaskOccurrenceRow.vue';
import TaskPageToolbar from '../components/TaskPageToolbar.vue';
import TaskPlanRow from '../components/TaskPlanRow.vue';
import TaskPlanDialog from '../components/dialogs/TaskPlanDialog.vue';
import QuickTaskDialog from '../components/dialogs/QuickTaskDialog.vue';
import { buildQuickTaskRequest } from '../utils/quick-task-request';
import type { TaskPlanStateFilter, TaskPlanViewModel, TaskSurface } from '../components/types';
import { useTaskToday } from '../composables/useTaskToday';
import TaskCompletionMeasurementDialog from '../components/dialogs/TaskCompletionMeasurementDialog.vue';
import { useTaskOccurrenceActionCoordinator } from '../composables/useTaskOccurrenceActionCoordinator';
import { useTaskCompletionTransition } from '../composables/useTaskCompletionTransition';
import { useTaskPlanListQuery } from '../composables/useTaskPlanListQuery';
import type {
  TaskNativeEditSession,
  TaskNativeSubmitContext,
} from '../composables/taskNativeEditSession';
import { useTaskPlanMutations } from '../composables/useTaskPlanMutations';
import { mapTaskPlanDtoToViewModel } from '../utils/task-plan-presentation';
import {
  groupTaskOccurrencesForToday,
  matchesTaskOccurrenceStatusFilter,
  sortTaskOccurrences,
  type TaskOccurrenceSort,
  type TaskOccurrenceStatusFilter,
} from '../utils/task-occurrence-presentation';
import { useTaskUiHost } from '../task-ui-host';
import type { TaskPlanListQueryInput } from '../task-ui-host';

const taskHost = useTaskUiHost();
const AppEmptyState = taskHost.components['AppEmptyState'];

const route = useRoute();
const router = useRouter();
const { t } = useI18n();
const nativeSurface = taskHost.useTaskNativeSurfaceRegistration();
let unregisterSession: (() => void) | null = null;
const surfaceActive = ref(true);
let goalScopeStale = false;
function handleSessionChange(session: TaskNativeEditSession | null) {
  unregisterSession?.();
  unregisterSession =
    session && surfaceActive.value
      ? (nativeSurface?.register(route.fullPath, session) ?? null)
      : null;
}
onActivated(() => {
  surfaceActive.value = true;
  if (goalScopeStale) {
    goalScopeStale = false;
    void resolveGoalScopeLabel();
  }
});
onDeactivated(() => {
  surfaceActive.value = false;
  handleSessionChange(null);
});
onBeforeUnmount(() => {
  surfaceActive.value = false;
  handleSessionChange(null);
});
const fullCreateDirty = ref(false);
const quickCreateDirty = ref(false);
const fullCreateBusy = ref(false);

const goalService = taskHost.useStrictInject(taskHost.GOAL_SERVICE_KEY, 'GoalService');

const resolveIdentityScope = taskHost.useServerStateIdentityScope();
const planPage = ref(1);

const activeSurface = ref<TaskSurface>('today');
const occurrenceStatusFilter = ref<TaskOccurrenceStatusFilter>('all');
const planStateFilter = ref<TaskPlanStateFilter>('all');
const labelFilterIds = ref<string[]>([]);
const occurrenceSort = ref<TaskOccurrenceSort>('time');
const showDialog = ref(false);
const showQuickTaskDialog = ref(false);
const quickSubmitError = ref('');
watch(showQuickTaskDialog, () => {
  quickSubmitError.value = '';
});
const createInitialGoalBinding = ref<TaskPlanViewModel['goalBinding']>(null);
const scopedGoalName = ref<string | null>(null);
const scopedKeyResultTitle = ref<string | null>(null);

const queryGoalId = computed(() =>
  typeof route.query.goalId === 'string' && route.query.goalId.length > 0
    ? route.query.goalId
    : null,
);
const queryKeyResultId = computed(() =>
  typeof route.query.keyResultId === 'string' && route.query.keyResultId.length > 0
    ? route.query.keyResultId
    : null,
);
const goalScopeLabel = computed(() => {
  if (!queryGoalId.value) return null;
  const goalLabel = scopedGoalName.value ?? t('task.management.scope.goal');
  if (!queryKeyResultId.value) return goalLabel;
  const keyResultLabel = scopedKeyResultTitle.value ?? t('task.management.scope.keyResult');
  return `${goalLabel} · ${keyResultLabel}`;
});
const planStateFilters: Record<TaskPlanStateFilter, TaskPlanListQueryInput> = {
  all: {},
  active: { status: ['Active'], outcome: ['Open'], archiveState: 'active' },
  paused: { status: ['Paused'], outcome: ['Open'], archiveState: 'active' },
  succeeded: { outcome: ['Succeeded'] },
  failed: { outcome: ['Failed'] },
  abandoned: { outcome: ['Abandoned'] },
  archived: { archiveState: 'archived' },
};
watch(
  [planStateFilter, labelFilterIds, queryGoalId, queryKeyResultId],
  () => {
    planPage.value = 1;
  },
  { deep: true, flush: 'sync' },
);
const taskListParams = computed(() => ({
  page: planPage.value,
  limit: 100,
  ...planStateFilters[planStateFilter.value],
  ...(labelFilterIds.value.length ? { labelIdsAll: labelFilterIds.value } : {}),
  ...(queryGoalId.value ? { goalId: queryGoalId.value } : {}),
  ...(queryGoalId.value && queryKeyResultId.value ? { keyResultId: queryKeyResultId.value } : {}),
}));
const {
  templates,
  total: planTotal,
  isLoading: templatesLoading,
  isError: templatesError,
  refetch: refetchTemplates,
} = useTaskPlanListQuery({
  params: taskListParams,
  enabled: () => surfaceActive.value && activeSurface.value === 'plans',
});
const { createPlanSafe, abandonPlanSafe, deletePlanSafe, isSaving } = useTaskPlanMutations();
taskHost.usePanelSurfaceStatus(
  computed(() =>
    fullCreateBusy.value || isSaving.value
      ? 'busy'
      : fullCreateDirty.value || quickCreateDirty.value
        ? 'dirty'
        : 'clean',
  ),
);
const {
  operations: occurrenceOperations,
  templates: occurrencePlanDetails,
  instances,
  now,
  isLoading: todayLoading,
  error: todayError,
  load: loadTodayOccurrences,
} = useTaskToday(() => activeSurface.value === 'today');
const actionCoordinator = useTaskOccurrenceActionCoordinator({
  operations: occurrenceOperations,
  resolveGoalBinding: (id) => {
    const occurrence =
      instances.value.find((item) => String(item.id) === id) ??
      (String(selectedOccurrence.value?.id) === id ? selectedOccurrence.value : null);
    return occurrence ? templateById.value.get(String(occurrence.planId))?.goalBinding : null;
  },
});
const {
  busyOccurrenceId,
  requestComplete: completeOccurrence,
  requestUncomplete: uncompleteOccurrence,
  requestMissed: markOccurrenceMissed,
  requestSkip: skipOccurrence,
  requestChecklistChange: setOccurrenceChecklistItem,
} = actionCoordinator;

const resolveTodayGroup = (
  occurrence: TaskOccurrenceClientDTO,
): 'overdue' | 'today' | 'completedToday' | 'hidden' => {
  if (!matchesTaskOccurrenceStatusFilter(occurrence, occurrenceStatusFilter.value, now.value)) {
    return 'hidden';
  }
  if (occurrence.status === 'Completed') {
    return 'completedToday';
  }
  const grouped = groupTaskOccurrencesForToday([occurrence], taskHost, now.value);
  return grouped.overdue.length > 0 ? 'overdue' : 'today';
};

const completionTransition = useTaskCompletionTransition<
  'overdue' | 'today' | 'completedToday' | 'hidden'
>({
  occurrences: instances,
  resolveGroup: resolveTodayGroup,
  shouldLeave: (occurrence, capturedGroup) => {
    const nextGroup = resolveTodayGroup(occurrence);
    if (nextGroup !== capturedGroup) return true;
    return occurrenceSort.value === 'status';
  },
});

const selectedOccurrence = ref<TaskOccurrenceClientDTO | null>(null);
const selectedPlanName = ref('');
async function updateInspectedOccurrence(action: Promise<TaskOccurrenceClientDTO | null>) {
  const identityScope = resolveIdentityScope();
  const updated = await action;
  // A corrected overdue occurrence can leave the bounded Today read while Inspect stays open.
  if (identityScope === resolveIdentityScope() && updated?.id === selectedOccurrence.value?.id) {
    selectedOccurrence.value = updated;
  }
}

function applyMeasuredCompletion(occurrence: TaskOccurrenceClientDTO) {
  if (occurrence.id === selectedOccurrence.value?.id) selectedOccurrence.value = occurrence;
}

function openOccurrenceInspect(id: string) {
  const occurrence = instances.value.find((item) => String(item.id) === id);
  if (!occurrence) return;
  selectedOccurrence.value = occurrence;
  selectedPlanName.value = templateById.value.get(String(occurrence.planId))?.name ?? '';
}
watch(
  () => instances.value.find((item) => item.id === selectedOccurrence.value?.id),
  (occurrence) => {
    if (occurrence) selectedOccurrence.value = occurrence;
  },
  { flush: 'sync' },
);

const templateById = computed(
  () =>
    new Map(
      [...occurrencePlanDetails.value, ...templates.value].map((template) => [
        String(template.id),
        template,
      ]),
    ),
);
const planViewModels = computed(() =>
  templates.value.map((template) => mapTaskPlanDtoToViewModel(template, t, taskHost)),
);
const availableLabels = computed(() => {
  const byId = new Map(
    [...templateById.value.values()]
      .flatMap((template) => template.labels)
      .map((label) => [label.id, label] as const),
  );
  return [...byId.values()].sort((a, b) => a.name.localeCompare(b.name));
});
const isLoading = computed(() =>
  activeSurface.value === 'plans' ? templatesLoading.value : todayLoading.value,
);
const loadError = computed(() =>
  activeSurface.value === 'plans' ? templatesError.value : Boolean(todayError.value),
);

function templateMatchesFilters(templateId: string): boolean {
  const template = templateById.value.get(templateId);
  if (!template) return false;
  if (queryGoalId.value && template.goalBinding?.goalId !== queryGoalId.value) return false;
  if (queryKeyResultId.value && template.goalBinding?.keyResultId !== queryKeyResultId.value)
    return false;
  if (
    labelFilterIds.value.length > 0 &&
    !labelFilterIds.value.every((labelId) => template.labels.some((label) => label.id === labelId))
  )
    return false;
  return true;
}

const filteredOccurrences = computed(() =>
  sortTaskOccurrences(
    completionTransition
      .mergeAnimating(instances.value)
      .filter(
        (occurrence) =>
          templateMatchesFilters(String(occurrence.planId)) &&
          (matchesTaskOccurrenceStatusFilter(occurrence, occurrenceStatusFilter.value, now.value) ||
            completionTransition.isCompleting(String(occurrence.id))),
      ),
    occurrenceSort.value,
    (templateId) => templateById.value.get(templateId)?.name ?? '',
  ),
);
type TaskOccurrenceGroupKey = 'overdue' | 'today' | 'completedToday';
// Overdue first, then Today, then Completed today; each occurrence renders once even when
// a merged read (bounded day + historical open) returns the same row twice.
const occurrenceGroups = computed(() => {
  const overdue: TaskOccurrenceClientDTO[] = [];
  const today: TaskOccurrenceClientDTO[] = [];
  const completedToday: TaskOccurrenceClientDTO[] = [];
  const seen = new Set<string>();
  for (const occurrence of filteredOccurrences.value) {
    const id = String(occurrence.id);
    if (seen.has(id)) continue;
    const group = completionTransition.getEffectiveGroup(occurrence);
    if (group === 'overdue') {
      seen.add(id);
      overdue.push(occurrence);
    } else if (group === 'today') {
      seen.add(id);
      today.push(occurrence);
    } else if (group === 'completedToday') {
      seen.add(id);
      completedToday.push(occurrence);
    }
  }
  return [
    {
      key: 'overdue' as const,
      label: t('task.management.group.overdue'),
      occurrences: overdue,
    },
    {
      key: 'today' as const,
      label: t('task.management.group.today'),
      occurrences: today,
    },
    {
      key: 'completedToday' as const,
      label: t('task.management.group.completedToday'),
      occurrences: completedToday,
    },
  ].filter((group) => group.occurrences.length > 0);
});
const visibleOccurrences = computed(() =>
  occurrenceGroups.value.flatMap((group) => group.occurrences),
);
// Disclosure state is view-local and never persisted: Overdue starts collapsed so a
// long history cannot push Today below the fold, Today & Completed today start open,
// and an Overdue group that is the only group starts open so the panel is never just headers.
const groupExpansionOverrides = ref<Partial<Record<TaskOccurrenceGroupKey, boolean>>>({});
const hasTodayGroup = computed(() => occurrenceGroups.value.some((group) => group.key === 'today'));
function isGroupExpanded(key: TaskOccurrenceGroupKey): boolean {
  const override = groupExpansionOverrides.value[key];
  if (override !== undefined) return override;
  return key === 'today' || key === 'completedToday' || !hasTodayGroup.value;
}
function toggleGroup(key: TaskOccurrenceGroupKey): void {
  groupExpansionOverrides.value = {
    ...groupExpansionOverrides.value,
    [key]: !isGroupExpanded(key),
  };
}
function matchesPlanState(template: TaskPlanViewModel): boolean {
  switch (planStateFilter.value) {
    case 'all':
      return true;
    case 'active':
      return !template.isArchived && template.outcome === 'Open' && Boolean(template.isActive);
    case 'paused':
      return !template.isArchived && template.outcome === 'Open' && Boolean(template.isPaused);
    case 'succeeded':
      return template.outcome === 'Succeeded';
    case 'failed':
      return template.outcome === 'Failed';
    case 'abandoned':
      return template.outcome === 'Abandoned';
    case 'archived':
      return Boolean(template.isArchived);
  }
}

const filteredPlans = computed(() =>
  planViewModels.value.filter(
    (template) => templateMatchesFilters(String(template.id)) && matchesPlanState(template),
  ),
);
const visibleItemCount = computed(() =>
  activeSurface.value === 'plans' ? filteredPlans.value.length : visibleOccurrences.value.length,
);

async function reloadSurface() {
  if (activeSurface.value === 'plans') await refetchTemplates();
  else await loadTodayOccurrences(true);
}

const goalNameById = ref<Record<string, string>>({});
const requestedGoalIds = new Set<string>();

function goalNameForPlan(planId: string): string | undefined {
  const template = templateById.value.get(String(planId));
  const goalId = template?.goalBinding?.goalId;
  return goalId ? goalNameById.value[String(goalId)] : undefined;
}

watch(
  [templateById, surfaceActive],
  ([map, active]) => {
    if (!active) return;
    const missingIds: string[] = [];
    for (const template of map.values()) {
      const goalId = template.goalBinding?.goalId;
      if (!goalId) continue;
      const key = String(goalId);
      if (requestedGoalIds.has(key)) continue;
      requestedGoalIds.add(key);
      missingIds.push(key);
    }
    if (!missingIds.length) return;
    const identityScope = resolveIdentityScope();
    for (const goalId of missingIds) {
      void goalService
        .getGoal?.(goalId)
        ?.then((result) => {
          if (identityScope !== resolveIdentityScope() || !result?.ok) return;
          goalNameById.value = {
            ...goalNameById.value,
            [goalId]: result.data.name,
          };
        })
        .catch(() => null);
    }
  },
  { immediate: true },
);

async function resolveGoalScopeLabel() {
  const identityScope = resolveIdentityScope();
  const goalId = queryGoalId.value;
  const keyResultId = queryKeyResultId.value;
  scopedGoalName.value = null;
  scopedKeyResultTitle.value = null;
  if (!goalId) return;

  const [goalResult, keyResultsResult] = await Promise.all([
    goalService.getGoal(goalId).catch(() => null),
    keyResultId ? goalService.getKeyResults(goalId).catch(() => null) : Promise.resolve(null),
  ]);
  if (
    identityScope !== resolveIdentityScope() ||
    goalId !== queryGoalId.value ||
    keyResultId !== queryKeyResultId.value
  )
    return;

  if (goalResult?.ok) scopedGoalName.value = goalResult.data.name;
  if (keyResultId && keyResultsResult?.ok) {
    scopedKeyResultTitle.value =
      keyResultsResult.data.keyResults.find((keyResult) => String(keyResult.id) === keyResultId)
        ?.title ?? null;
  }
}

function openCreateDialog() {
  createInitialGoalBinding.value = null;
  showDialog.value = true;
}

function openBoundTaskCreateDialog(goalId: string, keyResultId?: string | null) {
  createInitialGoalBinding.value = {
    goalId,
    keyResultId: keyResultId || null,
  };
  showDialog.value = true;
}
function openTaskDetail(id: string) {
  selectedOccurrence.value = null;
  void router.push({ name: 'task-detail', params: { id } });
}

function clearGoalScope() {
  void router.replace({ name: 'task-list' });
}

function closeDialog() {
  showDialog.value = false;
  createInitialGoalBinding.value = null;
  if (route.query.dialog === 'task-plan') {
    const query = { ...route.query };
    delete query.dialog;
    void router.replace({ query, hash: route.hash });
  }
}

function closeQuickTaskDialog() {
  showQuickTaskDialog.value = false;
  if (route.query.dialog !== 'quick-task') return;
  const query = { ...route.query };
  delete query.dialog;
  void router.replace({ query, hash: route.hash });
}

async function handleQuickSubmit({ title }: { title: string }) {
  quickSubmitError.value = '';
  const saved = await createPlanSafe(buildQuickTaskRequest(title, taskHost), 'quick');
  if (!saved) {
    quickSubmitError.value = t('task.error.operationFailed');
    return;
  }
  closeQuickTaskDialog();
  await loadTodayOccurrences(true);
}

async function handleSubmit(vm: TaskPlanViewModel, context?: TaskNativeSubmitContext) {
  const common = buildTaskPlanCreateRequest(vm, context?.createId);
  context?.onCreateAttempt();
  const saved = await createPlanSafe(common);
  if (saved) {
    closeDialog();
    await reloadSurface();
  }
  return saved?.plan ?? null;
}
async function abandon(id: string) {
  if (await abandonPlanSafe(id)) await refetchTemplates();
}
async function remove(vm: TaskPlanViewModel) {
  const confirmed = await useConfirm({
    title: t('task.management.deletePlan'),
    description: t('task.management.confirmDelete', { name: vm.title }),
    confirmText: t('common.delete'),
    cancelText: t('common.cancel'),
    variant: 'destructive',
  });
  if (!confirmed) return;
  if (await deletePlanSafe(vm.id)) await reloadSurface();
}

watch(
  [queryGoalId, queryKeyResultId],
  ([goalId]) => {
    if (goalId) activeSurface.value = 'plans';
    void resolveGoalScopeLabel();
  },
  { immediate: true },
);

watch(resolveIdentityScope, () => {
  selectedOccurrence.value = null;
  requestedGoalIds.clear();
  goalNameById.value = {};
  planPage.value = 1;
  if (!surfaceActive.value) {
    scopedGoalName.value = null;
    scopedKeyResultTitle.value = null;
    goalScopeStale = true;
    return;
  }
  void resolveGoalScopeLabel();
  if (activeSurface.value === 'today') void loadTodayOccurrences();
});

watch(activeSurface, (surface) => {
  if (surface === 'today') void loadTodayOccurrences();
});

watch(
  () => route.query.dialog,
  async (dialog, previousDialog) => {
    // Cached Task owners must not consume another tab's dialog query or clear its draft.
    await nextTick();
    if (!surfaceActive.value) return;
    showQuickTaskDialog.value = dialog === 'quick-task';
    // Only this query's full-editor transition owns its close. A create-and-bind
    // command can open the ordinary editor while the route update is settling.
    if (dialog === 'task-plan') showDialog.value = true;
    else if (previousDialog === 'task-plan') showDialog.value = false;
  },
  { immediate: true, flush: 'post' },
);

watch(
  () => [route.query.create, route.query.createGoalId, route.query.createKeyResultId] as const,
  ([create, createGoalId, createKeyResultId]) => {
    if (create !== '1' || typeof createGoalId !== 'string' || createGoalId.length === 0) return;
    openBoundTaskCreateDialog(
      createGoalId,
      typeof createKeyResultId === 'string' ? createKeyResultId : null,
    );
    void router.replace({ name: 'task-list' });
  },
  { immediate: true },
);

onMounted(() => {
  if (activeSurface.value === 'today') void loadTodayOccurrences();
});
</script>
