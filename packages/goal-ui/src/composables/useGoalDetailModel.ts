import { computed, ref, watch, type Ref } from 'vue';
import { useI18n } from 'vue-i18n';
import type { GoalClientPort } from '@memoflow/goal-client';
import type { GoalReminderConfigDTO, GoalTimeframe } from '@memoflow/goal-contracts';
import type {
  GoalWorkspaceKnowledgePage,
  GoalWorkspaceTaskPage,
} from '@memoflow/goal-workspace-contracts';
import { useGoalUiHost } from '../goal-ui-host';
import { useGoalWorkspace } from './useGoalWorkspace';
import {
  goalDetailWorkspaceErrorKey,
  goalInlineDrafts,
  hasMorePropertiesMenuItems,
  isGoalPastTarget,
  keyResultNameFrom,
  latestReviewText,
  linkedTaskCount,
  loadLinkedCollectionPages,
  pickKnowledgeCount,
  pickKnowledgePreview,
  pickLinkedKnowledgeDocumentIds,
  pickSelectedLabelOptions,
  pickTaskCount,
  pickTaskPreview,
  sortKeyResultsByCompletionAndOrder,
  sortLinkedTasksByOutcome,
} from '../views/goal-detail-pure';

export type GoalDetailModel = ReturnType<typeof useGoalDetailModel>;

/**
 * Read model + inline draft state for GoalDetailView.
 *
 * Owns the workspace read, the editable draft mirrors, label/reminder/task/
 * knowledge/review projections and the label catalog. Mutations stay in
 * `useGoalDetailActions`, which consumes the draft refs exposed here.
 */
export function useGoalDetailModel(goalId: Ref<string>, service: GoalClientPort) {
  const goalHost = useGoalUiHost();
  const { t } = useI18n();
  const { workspace, isLoading, error, errorKind, refresh } = useGoalWorkspace(goalId);
  const workspaceErrorKey = computed(() => goalDetailWorkspaceErrorKey(errorKind.value));
  const goal = computed(() => workspace.value?.goal ?? null);
  const keyResults = computed(() =>
    sortKeyResultsByCompletionAndOrder(goal.value?.keyResults ?? []),
  );
  goalHost.useTabObjectTitle(
    computed(() => {
      const current = goal.value;
      return current && String(current.id) === goalId.value ? current.name : null;
    }),
  );
  const taskCount = computed(() => pickTaskCount(workspace.value?.taskContext));
  const taskPreviewItems = computed(() => pickTaskPreview(workspace.value?.taskContext));
  const knowledgeCount = computed(() => pickKnowledgeCount(workspace.value?.knowledgeContext));
  const knowledgePreviewItems = computed(() =>
    pickKnowledgePreview(workspace.value?.knowledgeContext),
  );
  const linkedKnowledgeDocumentIds = computed(() =>
    pickLinkedKnowledgeDocumentIds(workspace.value?.knowledgeContext),
  );
  const recordRevision = ref(0);
  const isSaving = ref(false);
  const mutationError = ref<string | null>(null);
  const labelCreateError = ref<string | null>(null);

  const nameDraft = ref('');
  const summaryDraft = ref('');
  const descriptionDraft = ref('');
  const startDraft = ref<GoalTimeframe | null>(null);
  const targetDraft = ref<GoalTimeframe | null>(null);
  const labelIdsDraft = ref<string[]>([]);
  const reminderConfigDraft = ref<GoalReminderConfigDTO | null>(null);
  const showStartEditor = ref(false);
  const showTargetEditor = ref(false);
  const showLabelsEditor = ref(false);
  const labelsPopoverOpen = ref(false);

  const {
    options: labelOptions,
    isLoading: labelsLoading,
    createLabel,
  } = goalHost.useLabelCatalog();

  const selectedLabelOptions = computed(() =>
    pickSelectedLabelOptions(labelIdsDraft.value, labelOptions.value, goal.value?.labels ?? []),
  );

  const reviewCount = computed(() => workspace.value?.recentReviews.length ?? 0);
  const latestReview = computed(() => workspace.value?.recentReviews[0] ?? null);
  const latestReviewTextValue = computed(() =>
    latestReviewText(latestReview.value, goalHost.formatProductDate),
  );
  const pastTarget = computed(() => isGoalPastTarget(goal.value, goalHost.getProductTodayYmd()));
  const completionPromptGoals = computed(() => (goal.value ? [goal.value] : []));

  function hasMoreMenuItems(pendingReminderCount: number): boolean {
    return hasMorePropertiesMenuItems({
      startDraft: startDraft.value,
      targetDraft: targetDraft.value,
      showStartEditor: showStartEditor.value,
      showTargetEditor: showTargetEditor.value,
      showLabelsEditor: showLabelsEditor.value,
      labelIdsDraft: labelIdsDraft.value,
      pendingReminderCount,
      taskCount: taskCount.value,
      knowledgeCount: knowledgeCount.value,
      reviewCount: reviewCount.value,
    });
  }

  function loadLinkedTasks(): Promise<GoalWorkspaceTaskPage['items']> {
    const id = goalId.value;
    return loadLinkedCollectionPages((page) => service.getGoalWorkspaceTasks(id, page)).then(
      (items) => sortLinkedTasksByOutcome(items),
    );
  }

  function loadLinkedKnowledge(): Promise<GoalWorkspaceKnowledgePage['items']> {
    const id = goalId.value;
    return loadLinkedCollectionPages((page) => service.getGoalWorkspaceKnowledge(id, page));
  }

  function taskStateLabel(task: { outcome: string; status: string }): string {
    return t(
      task.outcome === 'Open'
        ? `task.templateCard.status${task.status}`
        : `task.templateCard.outcome${task.outcome}`,
    );
  }

  function linkedTaskCountFor(keyResultId: string): number {
    return linkedTaskCount(workspace.value?.taskContext, keyResultId);
  }

  function keyResultName(keyResultId: string): string {
    return keyResultNameFrom(keyResults.value, keyResultId, t('goal.keyResultFallback'));
  }

  function resetInlineDrafts(): void {
    const drafts = goalInlineDrafts(goal.value);
    if (!drafts) return;
    nameDraft.value = drafts.name;
    summaryDraft.value = drafts.summary;
    descriptionDraft.value = drafts.description;
    startDraft.value = drafts.start;
    targetDraft.value = drafts.target;
    labelIdsDraft.value = drafts.labelIds;
    reminderConfigDraft.value = drafts.reminderConfig;
  }

  watch(
    () => goal.value?.version,
    () => resetInlineDrafts(),
    { immediate: true },
  );

  const krExpandedOverrides = ref<Record<string, boolean>>({});
  function isKrExpanded(kr: { id: unknown; isCompleted: boolean }): boolean {
    return krExpandedOverrides.value[String(kr.id)] ?? !kr.isCompleted;
  }
  function toggleKrExpanded(kr: { id: unknown; isCompleted: boolean }): void {
    krExpandedOverrides.value = {
      ...krExpandedOverrides.value,
      [String(kr.id)]: !isKrExpanded(kr),
    };
  }

  return {
    // read model
    workspace,
    isLoading,
    error,
    errorKind,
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
    // drafts + editors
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
    // derivations
    reviewCount,
    latestReview,
    latestReviewText: latestReviewTextValue,
    pastTarget,
    completionPromptGoals,
    hasMoreMenuItems,
    // helpers
    resetInlineDrafts,
    loadLinkedTasks,
    loadLinkedKnowledge,
    taskStateLabel,
    linkedTaskCount: linkedTaskCountFor,
    keyResultName,
    krExpandedOverrides,
    isKrExpanded,
    toggleKrExpanded,
  };
}
