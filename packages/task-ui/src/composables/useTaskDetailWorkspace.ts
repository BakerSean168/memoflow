/**
 * Task Detail read model.
 *
 * Owns the workspace query, the view-model projection, the derived read
 * projections the detail surface renders (execution summary, linked notes, Goal
 * context, schedule/reminder chips, label catalog) and the host registrations
 * those reads need. It never writes: every mutation lives in a sibling
 * composable.
 */
import { computed, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRoute } from 'vue-router';
import { useTaskGoalBindingOptions } from './useTaskGoalBindingOptions';
import { useTaskPlanWorkspaceQuery } from './useTaskPlanWorkspaceQuery';
import { useTaskUiHost } from '../task-ui-host';
import {
  isGoalBindingLinkOnly,
  isGoalContextAvailable,
  resolveGoalContextKeyResultName,
  resolveGoalContextText,
  resolveLabelIds,
  resolveReminderTriggers,
  resolveScheduleChipLabel,
  resolveTaskReminderConfig,
} from '../utils/task-detail-presentation';
import { mapTaskPlanDtoToViewModel } from '../utils/task-plan-presentation';
import { sortTaskOccurrences } from '../utils/task-occurrence-presentation';

export function useTaskDetailWorkspace() {
  const taskHost = useTaskUiHost();
  const route = useRoute();
  const { t } = useI18n();
  const id = computed(() => String(route.params.id ?? ''));

  const {
    workspace,
    query: workspaceQuery,
    refetch: refetchWorkspace,
  } = useTaskPlanWorkspaceQuery(id);

  const currentTemplate = computed(() => workspace.value?.plan ?? null);
  taskHost.useTabObjectTitle(
    computed(() => {
      const plan = currentTemplate.value;
      return plan && String(plan.id) === id.value ? plan.name : null;
    }),
  );
  const viewModel = computed(() =>
    currentTemplate.value ? mapTaskPlanDtoToViewModel(currentTemplate.value, t, taskHost) : null,
  );
  const isLoading = computed(() => workspaceQuery.isPending.value);
  const loadError = computed(() => workspaceQuery.isError.value);
  const templateOccurrences = computed(() => workspace.value?.recentOccurrences ?? []);
  const sortedOccurrences = computed(() =>
    sortTaskOccurrences(templateOccurrences.value, 'time', () => viewModel.value?.title ?? ''),
  );
  const executionSummary = computed(
    () =>
      workspace.value?.occurrenceSummary ?? {
        total: 0,
        completed: 0,
        missed: 0,
        skipped: 0,
        pending: 0,
        inProgress: 0,
        completionRate: 0,
      },
  );
  const linkedNotes = computed(() => workspace.value?.linkedNotes ?? []);
  const goalContextText = computed(() =>
    resolveGoalContextText(t, workspace.value?.goalContext ?? null),
  );
  const goalContextAvailable = computed(() =>
    isGoalContextAvailable(workspace.value?.goalContext ?? null),
  );
  const goalBindingIsLinkOnly = computed(() => isGoalBindingLinkOnly(viewModel.value));
  const goalContextKeyResultName = computed(() =>
    resolveGoalContextKeyResultName(workspace.value?.goalContext ?? null),
  );
  const scheduleChipLabel = computed(() => resolveScheduleChipLabel(t, viewModel.value?.schedule));
  const taskReminderConfig = computed(() => resolveTaskReminderConfig(viewModel.value));
  const reminderTriggers = computed(() => resolveReminderTriggers(taskReminderConfig.value));
  const labelIds = computed(() => (viewModel.value ? resolveLabelIds(viewModel.value) : []));

  const {
    goals: goalOptions,
    keyResultsByGoal,
    loadingGoals,
    loadingKeyResults,
    keyResultErrorsByGoal,
    loadGoals,
    loadGoalBinding,
    loadKeyResults,
  } = useTaskGoalBindingOptions();
  const {
    options: labelOptions,
    isLoading: labelsLoading,
    createLabel,
  } = taskHost.useLabelCatalog();

  watch(
    viewModel,
    (value) => {
      if (!value) return;
      if (value.goalBinding?.goalId) void loadGoalBinding(value.goalBinding.goalId);
    },
    { immediate: true },
  );
  watch(
    () => id.value,
    () => {
      void loadGoals();
    },
    { immediate: true },
  );

  function requestKeyResults(goalId: string, force = false) {
    return loadKeyResults(goalId, force);
  }

  return {
    id,
    workspace,
    refetchWorkspace,
    currentTemplate,
    viewModel,
    isLoading,
    loadError,
    templateOccurrences,
    sortedOccurrences,
    executionSummary,
    linkedNotes,
    goalContextText,
    goalContextAvailable,
    goalBindingIsLinkOnly,
    goalContextKeyResultName,
    scheduleChipLabel,
    taskReminderConfig,
    reminderTriggers,
    labelIds,
    goalOptions,
    keyResultsByGoal,
    loadingGoals,
    loadingKeyResults,
    keyResultErrorsByGoal,
    labelOptions,
    labelsLoading,
    createLabel,
    requestKeyResults,
  };
}
