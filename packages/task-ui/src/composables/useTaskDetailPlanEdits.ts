/**
 * Task Detail plan edits.
 *
 * Every inline write on the detail surface funnels through here: the canonical
 * diffing update, importance / labels / reminders, the custom absolute reminder
 * picker and label creation, plus the plan lifecycle actions (pause / activate /
 * abandon / delete) and quick Goal binding. Each helper reports whether the write
 * landed so the view can refresh, close its editor, or keep the draft.
 */
import { ref, type Ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { useConfirm } from '@memoflow/ui-vue-shadcn';
import type { GoalId } from '@memoflow/goal-contracts';
import type { ImportanceLevel } from '@memoflow/shared-primitives';
import type { TaskReminderConfigDTO, UpdateTaskPlanReq } from '@memoflow/task-contracts';
import type { PlatformLabelCatalog } from '@memoflow/ui-host-contracts';
import type { TaskPlanViewModel } from '../components/types';
import { useTaskPlanMutations } from './useTaskPlanMutations';
import { useTaskUiHost } from '../task-ui-host';
import {
  appendAbsoluteReminderTrigger,
  buildTaskPlanUpdateRequest,
  resolveLabelIds,
} from '../utils/task-detail-presentation';

export interface TaskDetailPlanEditOptions {
  id: Ref<string>;
  viewModel: Ref<TaskPlanViewModel | null>;
  reminderTriggers: Ref<TaskReminderConfigDTO['triggers']>;
  refetchWorkspace: () => Promise<unknown>;
  createLabel: PlatformLabelCatalog['createLabel'];
  /** Called after a successful importance write so the view closes its chip editor. */
  onImportanceSaved?: () => void;
  /** Called after a successful label write with the resulting label count. */
  onLabelsSaved?: (labelCount: number) => void;
  /** Called after a successful reminder write with the persisted configuration. */
  onRemindersSaved?: (config: TaskReminderConfigDTO | null) => void;
  /** Called after a successful quick Goal binding. */
  onGoalBound?: () => void;
}

export function useTaskDetailPlanEdits(options: TaskDetailPlanEditOptions) {
  const taskHost = useTaskUiHost();
  const { t } = useI18n();
  const {
    updatePlanSafe,
    activatePlanSafe,
    pausePlanSafe,
    abandonPlanSafe,
    deletePlanSafe,
    isSaving,
  } = useTaskPlanMutations();

  const labelCreateError = ref<string | null>(null);

  /** Bound update: callers never re-thread the plan id. */
  function updatePlan(req: UpdateTaskPlanReq) {
    return updatePlanSafe(options.id.value, req);
  }

  async function saveInlinePlan(vm: TaskPlanViewModel): Promise<void> {
    const current = options.viewModel.value;
    if (!current) return;
    const req = buildTaskPlanUpdateRequest(current, vm);
    if (Object.keys(req).length === 0) return;
    const result = await updatePlan(req);
    if (result) await options.refetchWorkspace();
  }

  async function saveImportance(value: ImportanceLevel): Promise<void> {
    if (options.viewModel.value?.importance !== value) {
      await updatePlan({ importance: value });
    }
    options.onImportanceSaved?.();
  }

  async function saveLabelIds(ids: string[]): Promise<boolean> {
    const saved = await updatePlan({ labelIds: ids });
    if (!saved) return false;
    options.onLabelsSaved?.(ids.length);
    await options.refetchWorkspace();
    return true;
  }

  async function toggleLabelSelection(labelId: string): Promise<void> {
    const current = options.viewModel.value;
    const ids = current ? resolveLabelIds(current) : [];
    const next = ids.includes(labelId) ? ids.filter((id) => id !== labelId) : [...ids, labelId];
    await saveLabelIds(next);
  }

  async function saveReminderConfig(value: TaskReminderConfigDTO | null): Promise<boolean> {
    const saved = await updatePlan({ reminderConfig: value });
    if (!saved) return false;
    options.onRemindersSaved?.(value);
    await options.refetchWorkspace();
    return true;
  }

  async function addCustomAbsoluteReminder(value: number): Promise<void> {
    const next = appendAbsoluteReminderTrigger(
      options.reminderTriggers.value,
      value,
      Number(taskHost.getProductTime().now()),
    );
    if (!next) return;
    await saveReminderConfig(next);
  }

  async function createAndSelectLabel(name: string): Promise<void> {
    labelCreateError.value = null;
    try {
      const label = await options.createLabel(name);
      const current = options.viewModel.value;
      const ids = current ? resolveLabelIds(current) : [];
      await saveLabelIds([...new Set([...ids, label.id])]);
    } catch (error) {
      labelCreateError.value =
        error instanceof Error ? error.message : t('task.metadata.labelCreateFailed');
    }
  }

  async function quickBindGoal(goalId: string): Promise<boolean> {
    const saved = await updatePlan({
      goalBinding: { goalId: goalId as GoalId, keyResultId: null, progressRule: null },
    });
    if (!saved) return false;
    options.onGoalBound?.();
    await options.refetchWorkspace();
    return true;
  }

  async function pause(): Promise<void> {
    if (await pausePlanSafe(options.id.value)) await options.refetchWorkspace();
  }

  async function activate(): Promise<void> {
    if (await activatePlanSafe(options.id.value)) await options.refetchWorkspace();
  }

  async function abandon(): Promise<void> {
    if (await abandonPlanSafe(options.id.value)) await options.refetchWorkspace();
  }

  /** Returns true when the plan was deleted, so the caller can leave the surface. */
  async function remove(): Promise<boolean> {
    const confirmed = await useConfirm({
      title: t('task.management.deletePlan'),
      description: t('task.management.confirmDelete', {
        name: options.viewModel.value?.title ?? '',
      }),
      confirmText: t('common.delete'),
      cancelText: t('common.cancel'),
      variant: 'destructive',
    });
    if (!confirmed) return false;
    return !!(await deletePlanSafe(options.id.value));
  }

  return {
    isSaving,
    updatePlan,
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
    remove,
  };
}
