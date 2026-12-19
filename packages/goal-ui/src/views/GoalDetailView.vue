<template>
  <section
    class="flex h-full min-h-0 flex-col overflow-hidden bg-background"
    data-testid="goal-detail-view"
  >
    <ModuleHeader data-testid="goal-detail-toolbar">
      <template #leading>
        <Button variant="ghost" size="sm" @click="router.push({ name: 'goal-list' })">
          <ArrowLeft class="mr-1 h-4 w-4" />
          {{ t('common.back') }}
        </Button>
      </template>
    </ModuleHeader>

    <div
      v-if="isLoading && !workspace"
      class="flex flex-1 items-center justify-center text-sm text-muted-foreground"
    >
      {{ t('common.loading') }}
    </div>
    <div
      v-else-if="error && !workspace"
      role="alert"
      data-testid="goal-not-found"
      class="m-4 rounded-md border border-destructive/30 bg-destructive/5 p-4 text-sm text-destructive"
    >
      {{ t(workspaceErrorKey) }}
      <Button variant="ghost" @click="refresh()">{{ t('goal.inspect.retry') }}</Button>
      <Button v-if="hasGoalOverlayRoute" variant="ghost" @click="closeGoalOverlay">{{
        t('common.close')
      }}</Button>
    </div>

    <div v-else-if="!goal" role="alert" data-testid="goal-not-found" class="m-4 p-4 text-sm">
      {{ t('goal.inspect.goalNotFound') }}
      <Button v-if="hasGoalOverlayRoute" variant="ghost" @click="closeGoalOverlay">{{
        t('common.close')
      }}</Button>
    </div>
    <div
      v-else-if="goal && workspace"
      class="min-h-0 flex-1 overflow-auto scrollbar-gutter-stable px-3 py-3 @md/panel:px-5 @md/panel:py-4"
    >
      <div class="mx-auto max-w-5xl space-y-6">
        <div v-if="error" role="alert" class="rounded-md border p-3 text-sm text-destructive">
          {{ t(workspaceErrorKey) }}
          <Button variant="ghost" :disabled="isLoading" @click="refresh()">{{
            t('goal.inspect.retry')
          }}</Button>
        </div>
        <GoalDetailHeader
          :goal="goal"
          :goal-id="goalId"
          :disabled="isSaving || !!goal.archivedAt"
          :name-draft="nameDraft"
          :summary-draft="summaryDraft"
          :start-draft="startDraft"
          :target-draft="targetDraft"
          :label-ids-draft="labelIdsDraft"
          :reminder-config-draft="reminderConfigDraft"
          :show-start-editor="showStartEditor"
          :show-target-editor="showTargetEditor"
          :show-labels-editor="showLabelsEditor"
          :labels-popover-open="labelsPopoverOpen"
          :labels-loading="labelsLoading"
          :label-options="labelOptions"
          :selected-label-options="selectedLabelOptions"
          :pending-reminder-triggers="pendingReminderTriggers"
          :has-more-properties-menu-items="hasMoreMenuItems(pendingReminderTriggers.length)"
          :past-target="pastTarget"
          :task-count="taskCount"
          :task-preview-items="taskPreviewItems"
          :knowledge-count="knowledgeCount"
          :knowledge-preview-items="knowledgePreviewItems"
          :linked-knowledge-document-ids="linkedKnowledgeDocumentIds"
          :review-count="reviewCount"
          :latest-review-text="latestReviewText"
          :open-local-vault-note="openLocalVaultNote"
          :load-linked-tasks="loadLinkedTasks"
          :load-linked-knowledge="loadLinkedKnowledge"
          :task-state-label="taskStateLabel"
          :mutation-error="mutationError"
          :label-create-error="labelCreateError"
          @save-name="saveName"
          @save-summary="saveSummary"
          @reset-drafts="resetInlineDrafts"
          @change-status="changeStatus"
          @save-start="saveStart"
          @save-target="saveTarget"
          @save-reminder-config="saveReminderConfig"
          @open-custom-reminder-picker="openCustomReminderPicker"
          @show-start-editor="showStartEditor = true"
          @show-target-editor="showTargetEditor = true"
          @toggle-label-selection="toggleLabelSelection"
          @open-labels-editor="openLabelsEditor"
          @save-label-ids="saveLabelIds"
          @create-and-select-label="createAndSelectLabel"
          @create-task-for-goal="createTaskForGoal()"
          @knowledge-changed="handleKnowledgeChanged"
          @open-review-create="openReviewCreate"
          @remove-reminder-trigger="removeReminderTrigger"
          @open-knowledge="openKnowledge"
          @open-task="openTask"
          @open-latest-review="openLatestReview"
          @update:name-draft="nameDraft = $event"
          @update:summary-draft="summaryDraft = $event"
          @update:labels-popover-open="labelsPopoverOpen = $event"
        />

        <!-- Desktop fills this slot with host-native plugin cards; Web leaves it empty. -->
        <slot name="plugin-cards" />

        <section class="space-y-2" data-testid="goal-workspace-description">
          <h2 class="text-sm font-medium text-muted-foreground">
            {{ t('goal.dialog.description') }}
          </h2>
          <ProductAutoTextarea
            v-model="descriptionDraft"
            :max-length="10000"
            :rows="3"
            data-testid="goal-detail-description"
            class="-mx-1 min-h-16 rounded-md px-1 text-sm leading-6 text-foreground/90 transition-colors hover:bg-[hsl(var(--hover)/0.62)] focus-visible:bg-[hsl(var(--selected)/0.72)]"
            :placeholder="t('goal.dialog.descriptionLongPlaceholder')"
            :disabled="isSaving || !!goal.archivedAt"
            @blur="saveDescription"
            @keydown.ctrl.enter.prevent="blurKeyboardTarget"
            @keydown.meta.enter.prevent="blurKeyboardTarget"
            @keydown.esc.prevent="resetInlineDrafts"
          />
        </section>

        <GoalDetailKeyResults
          :goal="goal"
          :key-results="keyResults"
          :disabled="isSaving || !!goal.archivedAt"
          :is-kr-expanded="isKrExpanded"
          :linked-task-count="linkedTaskCount"
          :update-kr-fields="updateKrFields"
          @open-create-kr="openCreateKr"
          @open-quick-check-in="openQuickCheckIn"
          @toggle-kr-expanded="toggleKrExpanded"
          @open-task-scope="openTaskScope"
          @create-task-for-goal="createTaskForGoal"
          @open-kr="openKr"
          @remove-kr="removeKr"
        />

        <section
          v-if="workspace.recentProgress.length"
          class="space-y-3"
          data-testid="goal-workspace-progress"
        >
          <h2 class="font-semibold">{{ t('goal.list.recentProgress') }}</h2>
          <div class="divide-y border-y border-[hsl(var(--border-subtle))]">
            <div v-for="record in workspace.recentProgress" :key="record.id" class="px-4 py-3">
              <div class="flex items-center justify-between gap-3">
                <p class="min-w-0 truncate text-sm font-medium">
                  {{ keyResultName(record.keyResultId) }}
                </p>
                <span class="shrink-0 text-xs text-muted-foreground">{{
                  formatProductDate(record.recordedAt)
                }}</span>
              </div>
              <div
                class="mt-1 flex items-center justify-between gap-3 text-xs text-muted-foreground"
              >
                <span class="shrink-0 tabular-nums">
                  {{ record.value >= 0 ? '+' : '' }}{{ record.value }} → {{ record.valueAfter }}
                </span>
                <span class="min-w-0 truncate text-right">
                  {{ formatRecentProgressMetaText(record) }}
                </span>
              </div>
            </div>
          </div>
        </section>
      </div>
    </div>

    <ProductDateTimePicker
      :open="customReminderPickerOpen"
      :model-value="null"
      :title="t('goal.reminder.customDialogTitle')"
      :description="t('goal.reminder.customDialogDescription')"
      :time-label="t('goal.reminder.customClockTime')"
      :hour-label="t('goal.reminder.hour')"
      :minute-label="t('goal.reminder.minute')"
      :cancel-label="t('common.cancel')"
      :apply-label="t('goal.reminder.setReminder')"
      :return-to-today-label="t('goal.dialog.returnToToday')"
      :invalid-time-text="t('goal.reminder.invalidClockTime')"
      :past-time-text="t('goal.reminder.pastTime')"
      :min-value="customReminderMinValue"
      test-id="goal-custom-reminder-picker"
      @update:open="customReminderPickerOpen = $event"
      @apply="addCustomAbsoluteReminder"
    />

    <GoalKeyResultInspectDialog
      v-if="goal && inspectedKrId"
      :goal="goal"
      :key-result="inspectedKr"
      :task-availability="workspace?.taskContext.availability ?? 'Unavailable'"
      :record-revision="recordRevision"
      @close="closeGoalOverlay"
      @check-in="openQuickCheckIn(inspectedKrId)"
      @open-task="openTask"
      @open-task-scope="openTaskScope(inspectedKrId)"
    />
    <GoalReviewCreateDialog
      v-if="goal && reviewCreateOpen"
      :open="reviewCreateOpen"
      :goal-id="goalId"
      :goal-name="goal.name"
      :expected-version="goal.version"
      @close="closeGoalOverlay"
      @dirty-change="reviewDraftDirty = $event"
      @busy-change="reviewDraftBusy = $event"
      @saved="handleReviewSaved"
    />
    <GoalReviewInspectDialog
      v-if="goal && reviewDetailOpen"
      :open="reviewDetailOpen"
      :goal-name="goal.name"
      :review="reviewDetail"
      :loading="reviewDetailLoading"
      :load-error="reviewDetailError"
      @close="closeGoalOverlay"
    />
    <GoalRecordDialog ref="recordDialog" @saved="handleRecordSaved" />

    <KeyResultDialog
      ref="krDialog"
      :on-submit="saveKr"
      :goal-start="goal?.start ?? null"
      :goal-target="goal?.target ?? null"
    />
    <GoalCompletionPrompt :goals="completionPromptGoals" :complete-goal="completeFromPrompt" />
  </section>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useI18n } from 'vue-i18n';
import { toast } from 'vue-sonner';
import { ArrowLeft } from '@lucide/vue';
import { Button } from '@memoflow/ui-vue-shadcn';

import { useGoalUiHost } from '../goal-ui-host';
const goalHost = useGoalUiHost();
const { ProductAutoTextarea, ProductDateTimePicker, ModuleHeader } = goalHost.components;
const { formatProductDate } = goalHost;
const { GOAL_SERVICE_KEY } = goalHost;

import GoalDetailHeader from '../components/GoalDetailHeader.vue';
import GoalDetailKeyResults from '../components/GoalDetailKeyResults.vue';
import GoalKeyResultInspectDialog from '../components/dialogs/GoalKeyResultInspectDialog.vue';
import GoalReviewCreateDialog from '../components/dialogs/GoalReviewCreateDialog.vue';
import GoalReviewInspectDialog from '../components/dialogs/GoalReviewInspectDialog.vue';
import KeyResultDialog from '../components/dialogs/KeyResultDialog.vue';
import GoalRecordDialog from '../components/dialogs/GoalRecordDialog.vue';
import GoalCompletionPrompt from '../components/GoalCompletionPrompt.vue';
import { useGoal } from '../composables/useGoal';
import { useGoalDetailModel } from '../composables/useGoalDetailModel';
import { useGoalDetailReminders } from '../composables/useGoalDetailReminders';
import { useGoalDetailActions } from '../composables/useGoalDetailActions';
import { useGoalDetailReview } from '../composables/useGoalDetailReview';
import { formatRecentProgressMeta } from './goal-detail-pure';

const route = useRoute();
const router = useRouter();
const { t } = useI18n();
const service = goalHost.useStrictInject(GOAL_SERVICE_KEY, 'GoalService');
const openLocalVaultNote = goalHost.useOpenLocalVaultNote();
const goalId = computed(() => String(route.params.id ?? route.params.goalId ?? ''));
const inspectedKrId = computed(() => String(route.params.keyResultId ?? ''));
const reviewCreateOpen = computed(() => route.name === 'goal-review-create');
const reviewDetailOpen = computed(() => route.name === 'goal-review-detail');
const reviewedReviewId = computed(() =>
  reviewDetailOpen.value ? String(route.params.reviewId ?? '') : '',
);
const hasGoalOverlayRoute = computed(
  () => !!inspectedKrId.value || reviewCreateOpen.value || reviewDetailOpen.value,
);

const model = useGoalDetailModel(goalId, service);
const {
  workspace,
  isLoading,
  error,
  refresh,
  workspaceErrorKey,
  goal,
  keyResults,
  taskCount,
  taskPreviewItems,
  knowledgeCount,
  knowledgePreviewItems,
  linkedKnowledgeDocumentIds,
  recordRevision,
  isSaving,
  mutationError,
  labelCreateError,
  nameDraft,
  summaryDraft,
  descriptionDraft,
  startDraft,
  targetDraft,
  labelIdsDraft,
  reminderConfigDraft,
  showStartEditor,
  showTargetEditor,
  showLabelsEditor,
  labelsPopoverOpen,
  labelOptions,
  labelsLoading,
  createLabel,
  selectedLabelOptions,
  reviewCount,
  latestReview,
  latestReviewText,
  pastTarget,
  completionPromptGoals,
  hasMoreMenuItems,
  resetInlineDrafts,
  loadLinkedTasks,
  loadLinkedKnowledge,
  taskStateLabel,
  linkedTaskCount,
  keyResultName,
  isKrExpanded,
  toggleKrExpanded,
} = model;

const inspectedKr = computed(
  () => keyResults.value.find((kr) => String(kr.id) === inspectedKrId.value) ?? null,
);

function closeGoalOverlay(): void {
  void router.push({
    name: 'goal-detail',
    params: { id: goalId.value },
    query: route.query,
    hash: route.hash,
  });
}
async function handleRecordSaved(): Promise<void> {
  recordRevision.value += 1;
  await refresh();
}

const actions = useGoalDetailActions({
  goalId,
  goal,
  workspace,
  service,
  isSaving,
  mutationError,
  labelCreateError,
  refresh: async () => {
    await refresh();
    return workspace.value;
  },
  resetInlineDrafts,
  nameDraft,
  summaryDraft,
  descriptionDraft,
  startDraft,
  targetDraft,
  labelIdsDraft,
  reminderConfigDraft,
  showStartEditor,
  showTargetEditor,
  showLabelsEditor,
  labelsPopoverOpen,
  createLabel,
  router,
});
const {
  updateGoalFields,
  saveName,
  saveSummary,
  saveDescription,
  saveStart,
  saveTarget,
  saveLabelIds,
  toggleLabelSelection,
  openLabelsEditor,
  createAndSelectLabel,
  changeStatus,
  completeFromPrompt,
  updateKrFields,
  saveKr,
  removeKr,
  createTaskForGoal,
  openTaskScope,
  openTask,
  handleKnowledgeChanged,
} = actions;

const reminders = useGoalDetailReminders({
  goal,
  startDraft,
  targetDraft,
  reminderConfigDraft,
  updateGoalFields: (patch) => updateGoalFields(patch),
});
const {
  customReminderPickerOpen,
  customReminderMinValue,
  pendingReminderTriggers,
  saveReminderConfig,
  removeReminderTrigger,
  openCustomReminderPicker,
  addCustomAbsoluteReminder,
} = reminders;

const review = useGoalDetailReview({
  goalId,
  goal,
  workspace,
  reviewedReviewId,
  reviewDetailOpen,
  reviewCreateOpen,
  refresh: async () => {
    await refresh();
    return workspace.value;
  },
  service,
  route,
  router,
});
const {
  reviewDraftDirty,
  reviewDraftBusy,
  reviewDetail,
  reviewDetailLoading,
  reviewDetailError,
  handleReviewSaved,
} = review;

const krDialog = ref<InstanceType<typeof KeyResultDialog> | null>(null);
const recordDialog = ref<InstanceType<typeof GoalRecordDialog> | null>(null);
const { getGoalAggregateView } = useGoal();
async function openQuickCheckIn(keyResultId: string): Promise<void> {
  const requestedGoalId = goalId.value;
  const aggregate = await getGoalAggregateView(requestedGoalId);
  if (goalId.value !== requestedGoalId) return;
  if (aggregate) recordDialog.value?.openDialog(requestedGoalId, String(keyResultId));
}

function openCreateKr(): void {
  krDialog.value?.openForCreateKeyResult(goalId.value);
}

function openKr(keyResultId: string): void {
  void router.push({
    name: 'key-result-detail',
    params: { goalId: goalId.value, keyResultId },
    query: route.query,
    hash: route.hash,
  });
}

async function openKnowledge(relativePath: string | null): Promise<void> {
  if (!openLocalVaultNote || !relativePath) return;
  try {
    if (await openLocalVaultNote(relativePath)) return;
  } catch {
    // Both a failed command and a failed transport get the same short feedback.
  }
  toast.error(t('setting.knowledgeRepository.sync.openInObsidianFailed'));
}

function openReviewCreate(): void {
  if (!goal.value) return;
  void router.push({
    name: 'goal-review-create',
    params: { goalId: goal.value.id },
    query: route.query,
    hash: route.hash,
  });
}

function openLatestReview(): void {
  const reviewValue = latestReview.value;
  if (!reviewValue) {
    openReviewCreate();
    return;
  }
  void router.push({
    name: 'goal-review-detail',
    params: { goalId: goalId.value, reviewId: reviewValue.id },
    query: route.query,
    hash: route.hash,
  });
}

function blurKeyboardTarget(event: KeyboardEvent): void {
  (event.currentTarget as HTMLTextAreaElement | null)?.blur();
}

function formatRecentProgressMetaText(record: { authorship: string; comment?: string | null }) {
  return formatRecentProgressMeta(record, t);
}
</script>
