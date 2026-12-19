/**
 * Task Detail inline property editor state.
 *
 * Owns which inline property editor is open (schedule / recurrence / goal /
 * reminder / importance) plus the transient editors that only exist while the
 * plan still has nothing configured yet. This composable holds state and the
 * open/close transitions only; it never reads or writes the plan.
 */
import { ref } from 'vue';
import { useTaskUiHost } from '../task-ui-host';

/** Inline property editors opened from the metadata chips. */
export type TaskDetailPropertyEditor =
  | 'schedule'
  | 'recurrence'
  | 'goal'
  | 'reminder'
  | 'importance';

/** Plan facts the close transitions depend on. */
export interface TaskDetailEditorContext {
  /** True while the plan still has a Goal binding. */
  hasGoalBinding(): boolean;
  /** Configured reminder trigger count. */
  reminderTriggerCount(): number;
  /** Selected label count. */
  labelCount(): number;
}

export function useTaskDetailEditors(context: TaskDetailEditorContext) {
  const taskHost = useTaskUiHost();
  const activeProperty = ref<TaskDetailPropertyEditor | null>(null);
  const labelsPopoverOpen = ref(false);
  const showGoalEditor = ref(false);
  const showLabelsEditor = ref(false);
  const showReminderEditor = ref(false);
  const customReminderPickerOpen = ref(false);
  const customReminderMinValue = ref(Number(taskHost.getProductTime().now()));

  function setPropertyOpen(property: TaskDetailPropertyEditor, open: boolean): void {
    if (open) {
      activeProperty.value = property;
      return;
    }
    if (activeProperty.value === property) activeProperty.value = null;
    if (property === 'goal' && !context.hasGoalBinding()) showGoalEditor.value = false;
    if (property === 'reminder' && context.reminderTriggerCount() === 0) {
      showReminderEditor.value = false;
    }
  }

  function openGoalEditor(): void {
    showGoalEditor.value = true;
    activeProperty.value = 'goal';
  }

  function openLabelsEditor(): void {
    showLabelsEditor.value = true;
    labelsPopoverOpen.value = true;
  }

  function handleLabelsPopoverOpen(open: boolean): void {
    labelsPopoverOpen.value = open;
    if (!open && context.labelCount() === 0) showLabelsEditor.value = false;
  }

  function openReminderEditor(): void {
    showReminderEditor.value = true;
    activeProperty.value = 'reminder';
  }

  function openCustomReminderPicker(): void {
    customReminderMinValue.value = Number(taskHost.getProductTime().now());
    customReminderPickerOpen.value = true;
  }

  return {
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
  };
}
