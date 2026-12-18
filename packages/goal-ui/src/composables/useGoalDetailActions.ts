import { nextTick, type ComputedRef, type Ref } from 'vue';
import { useI18n } from 'vue-i18n';
import type { Router } from 'vue-router';
import { useConfirm } from '@memoflow/ui-vue-shadcn';
import type { GoalClientPort } from '@memoflow/goal-client';
import {
  GoalStatus,
  type AddKeyResultReq,
  type GoalReminderConfigDTO,
  type GoalTimeframe,
  type GoalStatus as GoalStatusValue,
  type UpdateKeyResultReq,
} from '@memoflow/goal-contracts';
import type { GoalWorkspaceReadModel } from '@memoflow/goal-workspace-contracts';
import { presentErrorMessage } from '@memoflow/transport-contracts/result';
import type { GoalPatch } from '../views/goal-detail-pure';

export type KeyResultInput = Omit<AddKeyResultReq, 'goalId' | 'expectedVersion'>;
export type LifecycleAction = 'plan' | 'activate' | 'complete' | 'abandon';

export interface GoalDetailActionsOps {
  goalId: Ref<string>;
  goal: ComputedRef<GoalWorkspaceReadModel['goal'] | null>;
  workspace: Ref<GoalWorkspaceReadModel | null>;
  service: GoalClientPort;
  isSaving: Ref<boolean>;
  mutationError: Ref<string | null>;
  labelCreateError: Ref<string | null>;
  refresh: () => Promise<GoalWorkspaceReadModel | null>;
  resetInlineDrafts: () => void;
  nameDraft: Ref<string>;
  summaryDraft: Ref<string>;
  descriptionDraft: Ref<string>;
  startDraft: Ref<GoalTimeframe | null>;
  targetDraft: Ref<GoalTimeframe | null>;
  labelIdsDraft: Ref<string[]>;
  reminderConfigDraft: Ref<GoalReminderConfigDTO | null>;
  showStartEditor: Ref<boolean>;
  showTargetEditor: Ref<boolean>;
  showLabelsEditor: Ref<boolean>;
  labelsPopoverOpen: Ref<boolean>;
  createLabel: (name: string) => Promise<{ id: string }>;
  router: Router;
}

/**
 * Mutation + navigation actions for GoalDetailView.
 *
 * Every service call keeps the original lock/refresh/error semantics:
 * `isSaving` gates concurrent writes, failures land in `mutationError` via
 * `presentErrorMessage`, and success refreshes the workspace read model.
 */
export function useGoalDetailActions(ops: GoalDetailActionsOps) {
  const { t } = useI18n();
  const { goal, goalId, service } = ops;

  async function updateGoalFields(patch: GoalPatch): Promise<boolean> {
    if (!goal.value || ops.isSaving.value) return false;
    ops.isSaving.value = true;
    ops.mutationError.value = null;
    try {
      const result = await service.updateGoal(goalId.value, {
        expectedVersion: goal.value.version,
        ...patch,
      });
      if (!result.ok) {
        ops.mutationError.value = presentErrorMessage(result.error);
        ops.resetInlineDrafts();
        return false;
      }
      await ops.refresh();
      return true;
    } finally {
      ops.isSaving.value = false;
    }
  }

  async function saveName(): Promise<void> {
    if (!goal.value) return;
    const next = ops.nameDraft.value.trim();
    if (!next) {
      ops.nameDraft.value = goal.value.name;
      return;
    }
    if (next === goal.value.name) return;
    ops.nameDraft.value = next;
    await updateGoalFields({ name: next });
  }

  async function saveSummary(): Promise<void> {
    if (!goal.value) return;
    const next = ops.summaryDraft.value.trim();
    const current = goal.value.summary ?? '';
    if (next === current) return;
    ops.summaryDraft.value = next;
    await updateGoalFields({ summary: next || null });
  }

  async function saveDescription(): Promise<void> {
    if (!goal.value) return;
    const next = ops.descriptionDraft.value.trim();
    const current = goal.value.description ?? '';
    if (next === current) return;
    ops.descriptionDraft.value = next;
    await updateGoalFields({ description: next || null });
  }

  async function saveStart(value: GoalTimeframe | null): Promise<void> {
    if (!goal.value) return;
    ops.startDraft.value = value ? { ...value } : null;
    if (JSON.stringify(value) === JSON.stringify(goal.value.start ?? null)) return;
    const saved = await updateGoalFields({ start: value });
    if (saved && !value) ops.showStartEditor.value = false;
  }

  async function saveTarget(value: GoalTimeframe | null): Promise<void> {
    if (!goal.value) return;
    ops.targetDraft.value = value ? { ...value } : null;
    if (JSON.stringify(value) === JSON.stringify(goal.value.target ?? null)) return;
    const saved = await updateGoalFields({ target: value });
    if (saved && !value) ops.showTargetEditor.value = false;
  }

  async function saveLabelIds(value: string[]): Promise<void> {
    if (!goal.value) return;
    ops.labelIdsDraft.value = [...value];
    const current = goal.value.labels.map((label) => label.id);
    if (JSON.stringify(value) === JSON.stringify(current)) return;
    const saved = await updateGoalFields({ labelIds: value });
    if (saved && value.length === 0) ops.showLabelsEditor.value = false;
  }

  async function toggleLabelSelection(labelId: string): Promise<void> {
    const next = ops.labelIdsDraft.value.includes(labelId)
      ? ops.labelIdsDraft.value.filter((id) => id !== labelId)
      : [...ops.labelIdsDraft.value, labelId];
    await saveLabelIds(next);
  }

  async function openLabelsEditor(): Promise<void> {
    ops.showLabelsEditor.value = true;
    await nextTick();
    ops.labelsPopoverOpen.value = true;
  }

  async function createAndSelectLabel(name: string): Promise<void> {
    ops.labelCreateError.value = null;
    try {
      const label = await ops.createLabel(name);
      if (ops.labelIdsDraft.value.includes(label.id)) return;
      await saveLabelIds([...ops.labelIdsDraft.value, label.id]);
    } catch {
      ops.labelCreateError.value = t('common.operationFailed');
    }
  }

  async function runLifecycle(action: LifecycleAction): Promise<boolean> {
    if (!goal.value || ops.isSaving.value) return false;
    ops.isSaving.value = true;
    ops.mutationError.value = null;
    try {
      const expectedVersion = goal.value.version;
      const result =
        action === 'plan'
          ? await service.planGoal(goalId.value, expectedVersion)
          : action === 'activate'
            ? await service.activateGoal(goalId.value, expectedVersion)
            : action === 'complete'
              ? await service.completeGoal(goalId.value, expectedVersion)
              : await service.abandonGoal(goalId.value, expectedVersion);
      if (!result.ok) {
        ops.mutationError.value = presentErrorMessage(result.error);
        return false;
      }
      await ops.refresh();
      return true;
    } finally {
      ops.isSaving.value = false;
    }
  }

  async function confirmAbandon(): Promise<void> {
    if (!goal.value) return;
    const confirmed = await useConfirm({
      title: t('goal.detail.abandonGoal'),
      description: goal.value.name,
      confirmText: t('goal.detail.abandonGoal'),
      cancelText: t('common.cancel'),
      variant: 'destructive',
    });
    if (confirmed) await runLifecycle('abandon');
  }

  async function changeStatus(next: GoalStatusValue): Promise<void> {
    if (!goal.value || next === goal.value.status) return;
    if (next === GoalStatus.Abandoned) {
      await confirmAbandon();
      return;
    }
    if (next === GoalStatus.Planned) {
      await runLifecycle('plan');
      return;
    }
    if (next === GoalStatus.InProgress) {
      await runLifecycle('activate');
      return;
    }
    if (next === GoalStatus.Completed) {
      await runLifecycle('complete');
    }
  }

  async function completeFromPrompt(): Promise<boolean> {
    return runLifecycle('complete');
  }

  async function updateKrFields(
    keyResultId: string,
    patch: Pick<
      UpdateKeyResultReq,
      'title' | 'description' | 'calculationMethod' | 'weight' | 'target'
    >,
  ): Promise<boolean> {
    if (!goal.value || ops.isSaving.value || goal.value.archivedAt) return false;
    const requestedGoalId = goalId.value;
    ops.isSaving.value = true;
    ops.mutationError.value = null;
    try {
      const result = await service.updateKeyResult(requestedGoalId, keyResultId, {
        ...patch,
        expectedVersion: goal.value.version,
      });
      if (goalId.value !== requestedGoalId) return false;
      if (!result.ok) {
        ops.mutationError.value = presentErrorMessage(result.error);
        return false;
      }
      if (ops.workspace.value) ops.workspace.value.goal = result.data.readModel;
      return true;
    } catch (error) {
      if (goalId.value === requestedGoalId) {
        ops.mutationError.value =
          error instanceof Error ? error.message : t('common.operationFailed');
      }
      return false;
    } finally {
      ops.isSaving.value = false;
    }
  }

  async function saveKr(payload: {
    goalId: string;
    keyResult: KeyResultInput;
    isEditing: boolean;
    keyResultId?: string;
  }): Promise<boolean> {
    if (!goal.value || ops.isSaving.value) return false;
    ops.isSaving.value = true;
    try {
      ops.mutationError.value = null;
      const request = { ...payload.keyResult, expectedVersion: goal.value.version };
      const result =
        payload.isEditing && payload.keyResultId
          ? await service.updateKeyResult(payload.goalId, payload.keyResultId, request)
          : await service.createKeyResult(payload.goalId, request);
      if (!result.ok) {
        ops.mutationError.value = presentErrorMessage(result.error);
        return false;
      }
      await ops.refresh();
      return true;
    } finally {
      ops.isSaving.value = false;
    }
  }

  async function removeKr(keyResultId: string): Promise<void> {
    if (!goal.value) return;
    const confirmed = await useConfirm({
      title: t('common.delete'),
      description: t('goal.detail.noKrDescription'),
      confirmText: t('common.delete'),
      cancelText: t('common.cancel'),
      variant: 'destructive',
    });
    if (!confirmed || !goal.value || ops.isSaving.value) return;
    ops.isSaving.value = true;
    try {
      const result = await service.deleteKeyResult(goalId.value, keyResultId, {
        expectedVersion: goal.value.version,
      });
      if (!result.ok) {
        ops.mutationError.value = presentErrorMessage(result.error);
        return;
      }
      await ops.refresh();
    } finally {
      ops.isSaving.value = false;
    }
  }

  function createTaskForGoal(keyResultId?: string): void {
    void ops.router.push({
      name: 'task-list',
      query: {
        create: '1',
        createGoalId: goalId.value,
        ...(keyResultId ? { createKeyResultId: keyResultId } : {}),
      },
    });
  }

  function openTaskScope(keyResultId?: string): void {
    void ops.router.push({
      name: 'task-list',
      query: {
        goalId: goalId.value,
        ...(keyResultId ? { keyResultId } : {}),
      },
    });
  }

  function openTask(taskPlanId: string): void {
    void ops.router.push({ name: 'task-detail', params: { id: taskPlanId } });
  }

  async function handleKnowledgeChanged(): Promise<void> {
    await ops.refresh();
  }

  return {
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
    runLifecycle,
    confirmAbandon,
    changeStatus,
    completeFromPrompt,
    updateKrFields,
    saveKr,
    removeKr,
    createTaskForGoal,
    openTaskScope,
    openTask,
    handleKnowledgeChanged,
  };
}
