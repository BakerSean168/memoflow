<template>
  <section
    class="flex h-full min-h-0 flex-col overflow-hidden bg-background"
    data-testid="task-plan-workspace"
  >
    <TaskDetailHeader
      :view-model="viewModel"
      @back="goBack"
      @pause="pause"
      @activate="activate"
      @abandon="abandon"
      @remove="remove"
    />

    <main
      class="min-h-0 flex-1 overflow-y-auto scrollbar-gutter-stable px-3 py-3 @md/panel:px-5 @md/panel:py-4"
      data-scroll-host="task-detail"
      data-testid="task-detail-scroll-host"
    >
      <div
        v-if="isLoading"
        class="flex min-h-72 items-center justify-center text-sm text-muted-foreground"
        data-testid="task-detail-loading"
      >
        <Loader2 class="mr-2 h-5 w-5 animate-spin" />
        {{ t('task.detail.loading') }}
      </div>

      <div
        v-else-if="loadError"
        class="mx-auto flex min-h-72 max-w-4xl flex-col items-center justify-center rounded-xl border border-destructive/30 bg-destructive/5 px-6 text-center"
        data-testid="task-detail-error"
      >
        <CircleAlert class="mb-3 h-7 w-7 text-destructive" />
        <h2 class="font-semibold">{{ t('task.error.loadFailedTitle') }}</h2>
        <p class="mt-1 text-sm text-muted-foreground">
          {{ t('task.error.loadFailedDescription') }}
        </p>
        <Button class="mt-4" size="sm" variant="outline" @click="reloadDetail">
          <RefreshCw class="mr-2 h-4 w-4" />
          {{ t('task.action.retry') }}
        </Button>
      </div>

      <div
        v-else-if="viewModel && currentTemplate"
        class="mx-auto flex w-full max-w-5xl flex-col gap-5"
      >
        <TaskDetailOverview
          v-model:title-draft="titleDraft"
          :state="overviewState"
          @save-title="saveTitle"
          @commit-title="commitTitleFromKeyboard"
          @reset-drafts="resetInlineDrafts"
          @pause="pause"
          @activate="activate"
          @abandon="abandon"
          @set-property-open="setPropertyOpen"
          @save-inline-plan="saveInlinePlan"
          @save-importance="saveImportance"
          @quick-bind-goal="quickBindGoal"
          @open-goal-editor="openGoalEditor"
          @open-goal-context="openGoalContext"
          @toggle-label="toggleLabelSelection"
          @open-labels-editor="openLabelsEditor"
          @labels-popover-open="handleLabelsPopoverOpen"
          @save-label-ids="saveLabelIds"
          @create-and-select-label="createAndSelectLabel"
          @save-reminder-config="saveReminderConfig"
          @open-custom-reminder="openCustomReminderPicker"
          @open-reminder-editor="openReminderEditor"
        />

        <TaskDetailDescription
          v-model:description-draft="descriptionDraft"
          :is-saving="isSaving"
          :is-archived="!!viewModel.isArchived"
          @save-description="saveDescription"
          @commit-description="commitDescriptionFromKeyboard"
          @reset-drafts="resetInlineDrafts"
        />

        <ChecklistSection
          :model-value="viewModel"
          :disabled="isSaving || !!viewModel.isArchived"
          @update:model-value="saveInlinePlan"
        />

        <TaskDetailExecutionSummary :summary="executionSummary" />

        <TaskDetailLinkedNotes :notes="linkedNotes" />

        <TaskDetailOccurrenceHistory
          :state="occurrenceHistoryState"
          @complete="completeOccurrence"
          @uncomplete="uncompleteOccurrence"
          @missed="markOccurrenceMissed"
          @skip="skipOccurrence"
          @checklist-change="setOccurrenceChecklistItem"
        />
      </div>

      <div
        v-else
        class="flex min-h-72 items-center justify-center text-sm text-muted-foreground"
        data-testid="task-detail-not-found"
      >
        {{ t('task.detail.notFound') }}
      </div>
    </main>

    <ProductDateTimePicker
      :open="customReminderPickerOpen"
      :model-value="null"
      :title="t('task.reminderMenu.customDialogTitle')"
      :description="t('task.reminderMenu.customDialogDescription')"
      :time-label="t('task.reminderMenu.customClockTime')"
      :hour-label="t('task.reminderMenu.hour')"
      :minute-label="t('task.reminderMenu.minute')"
      :cancel-label="t('common.cancel')"
      :apply-label="t('task.reminderMenu.setReminder')"
      :return-to-today-label="t('task.reminderMenu.returnToToday')"
      :invalid-time-text="t('task.reminderMenu.invalidClockTime')"
      :past-time-text="t('task.reminderMenu.pastTime')"
      :min-value="customReminderMinValue"
      test-id="task-custom-reminder-picker"
      @update:open="customReminderPickerOpen = $event"
      @apply="addCustomAbsoluteReminder"
    />
    <TaskCompletionMeasurementDialog :coordinator="actionCoordinator" />
  </section>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import { useRouter } from 'vue-router';
import { useI18n } from 'vue-i18n';
import { CircleAlert, Loader2, RefreshCw } from '@lucide/vue';
import { Button } from '@memoflow/ui-vue-shadcn';
import TaskDetailHeader from '../components/TaskDetail/TaskDetailHeader.vue';
import TaskDetailOverview from '../components/TaskDetail/TaskDetailOverview.vue';
import TaskDetailDescription from '../components/TaskDetail/TaskDetailDescription.vue';
import TaskDetailExecutionSummary from '../components/TaskDetail/TaskDetailExecutionSummary.vue';
import TaskDetailLinkedNotes from '../components/TaskDetail/TaskDetailLinkedNotes.vue';
import TaskDetailOccurrenceHistory from '../components/TaskDetail/TaskDetailOccurrenceHistory.vue';
import ChecklistSection from '../components/TaskPlanForm/sections/ChecklistSection.vue';
import TaskCompletionMeasurementDialog from '../components/dialogs/TaskCompletionMeasurementDialog.vue';
import { useTaskDetailDrafts } from '../composables/useTaskDetailDrafts';
import { useTaskDetailEditors } from '../composables/useTaskDetailEditors';
import { useTaskDetailPlanEdits } from '../composables/useTaskDetailPlanEdits';
import { useTaskDetailOccurrences } from '../composables/useTaskDetailOccurrences';
import { useTaskDetailWorkspace } from '../composables/useTaskDetailWorkspace';
import { useTaskUiHost } from '../task-ui-host';

const taskHost = useTaskUiHost();
const ProductDateTimePicker = taskHost.components['ProductDateTimePicker'];

const router = useRouter();
const { t } = useI18n();

const workspace = useTaskDetailWorkspace();
const {
  id,
  currentTemplate,
  viewModel,
  isLoading,
  loadError,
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
  refetchWorkspace,
} = workspace;

const editors = useTaskDetailEditors({
  hasGoalBinding: () => !!viewModel.value?.goalBinding,
  reminderTriggerCount: () => reminderTriggers.value.length,
  labelCount: () => labelIds.value.length,
});
const {
  activeProperty,
  labelsPopoverOpen,
  showGoalEditor,
  showLabelsEditor,
  showReminderEditor,
  customReminderPickerOpen,
  customReminderMinValue,
  setPropertyOpen,
  openGoalEditor,
  openLabelsEditor,
  handleLabelsPopoverOpen,
  openReminderEditor,
  openCustomReminderPicker,
} = editors;

const occurrences = useTaskDetailOccurrences({
  currentTemplate,
  refetchWorkspace,
});
const {
  actionCoordinator,
  completeOccurrence,
  uncompleteOccurrence,
  markOccurrenceMissed,
  skipOccurrence,
  setOccurrenceChecklistItem,
} = occurrences;

const planEdits = useTaskDetailPlanEdits({
  id,
  viewModel,
  reminderTriggers,
  refetchWorkspace,
  createLabel,
  onImportanceSaved: () => {
    activeProperty.value = null;
  },
  onLabelsSaved: (labelCount) => {
    if (labelCount > 0) showLabelsEditor.value = false;
  },
  onRemindersSaved: (config) => {
    if (config?.enabled && config.triggers.length > 0) showReminderEditor.value = false;
  },
  onGoalBound: () => {
    showGoalEditor.value = false;
    activeProperty.value = null;
  },
});
const {
  isSaving,
  labelCreateError,
  saveInlinePlan,
  saveImportance,
  saveLabelIds,
  toggleLabelSelection,
  saveReminderConfig,
  addCustomAbsoluteReminder,
  createAndSelectLabel,
  quickBindGoal,
  pause,
  activate,
  abandon,
  remove: deletePlan,
} = planEdits;

const drafts = useTaskDetailDrafts({
  viewModel,
  updatePlan: (req) => planEdits.updatePlan(req),
});
const {
  titleDraft,
  descriptionDraft,
  saveTitle,
  saveDescription,
  commitTitleFromKeyboard,
  commitDescriptionFromKeyboard,
  resetInlineDrafts,
} = drafts;

const hasMorePropertiesMenuItems = computed(
  () =>
    (!!viewModel.value && !viewModel.value.goalBinding && !showGoalEditor.value) ||
    (labelIds.value.length === 0 && !showLabelsEditor.value) ||
    (reminderTriggers.value.length === 0 && !showReminderEditor.value),
);

const overviewState = computed(() => ({
  viewModel: viewModel.value!,
  isSaving: isSaving.value,
  activeProperty: activeProperty.value,
  scheduleChipLabel: scheduleChipLabel.value,
  hasMorePropertiesMenuItems: hasMorePropertiesMenuItems.value,
  goalOptions: goalOptions.value,
  keyResultsByGoal: keyResultsByGoal.value,
  loadingGoals: loadingGoals.value,
  loadingKeyResults: loadingKeyResults.value,
  keyResultErrorsByGoal: keyResultErrorsByGoal.value,
  requestKeyResults,
  showGoalEditor: showGoalEditor.value,
  goalContextAvailable: goalContextAvailable.value,
  goalContextText: goalContextText.value,
  goalContextKeyResultName: goalContextKeyResultName.value,
  goalBindingIsLinkOnly: goalBindingIsLinkOnly.value,
  labelsPopoverOpen: labelsPopoverOpen.value,
  labelIds: labelIds.value,
  labelOptions: labelOptions.value,
  labelsLoading: labelsLoading.value,
  showLabelsEditor: showLabelsEditor.value,
  reminderTriggers: reminderTriggers.value,
  taskReminderConfig: taskReminderConfig.value,
  showReminderEditor: showReminderEditor.value,
  labelCreateError: labelCreateError.value,
}));

const occurrenceHistoryState = computed(() => ({
  occurrences: sortedOccurrences.value,
  hasOccurrences: sortedOccurrences.value.length > 0,
  template: currentTemplate.value!,
  busyOccurrenceId: occurrences.busyOccurrenceId.value,
  summary: executionSummary.value,
}));

function goBack(): void {
  void router.push({ name: 'task-list' });
}

function openGoalContext(): void {
  const context = workspace.workspace.value?.goalContext;
  if (context?.availability !== 'Available') return;
  void router.push({ name: 'goal-detail', params: { id: String(context.goalId) } });
}

async function remove(): Promise<void> {
  if (await deletePlan()) goBack();
}

async function reloadDetail(): Promise<void> {
  await refetchWorkspace();
}
</script>
