import { computed, ref, type ComputedRef, type Ref } from 'vue';
import { useI18n } from 'vue-i18n';
import {
  ReminderTriggerType,
  type GoalReminderConfigDTO,
  type GoalTimeframe,
  type ReminderTrigger,
} from '@memoflow/goal-contracts';
import { useGoalUiHost } from '../goal-ui-host';
import {
  cloneReminderConfig,
  pickPendingReminderTriggers,
  reminderTriggerKey,
  reminderTriggerLabel,
} from '../views/goal-detail-pure';

export interface GoalReminderOps {
  goal: ComputedRef<{ reminderConfig?: GoalReminderConfigDTO | null } | null>;
  startDraft: Ref<GoalTimeframe | null>;
  targetDraft: Ref<GoalTimeframe | null>;
  reminderConfigDraft: Ref<GoalReminderConfigDTO | null>;
  updateGoalFields: (patch: { reminderConfig: GoalReminderConfigDTO | null }) => Promise<boolean>;
}

/**
 * Reminder configuration behaviour for GoalDetailView: pending trigger
 * projection, custom absolute time picker, and trigger add/remove/save.
 */
export function useGoalDetailReminders(ops: GoalReminderOps) {
  const goalHost = useGoalUiHost();
  const { t } = useI18n();
  const customReminderPickerOpen = ref(false);
  const customReminderMinValue = ref(Number(goalHost.getProductTime().now()));

  const pendingReminderTriggers = computed(() =>
    pickPendingReminderTriggers(
      ops.reminderConfigDraft.value,
      ops.startDraft.value,
      ops.targetDraft.value,
      Number(goalHost.getProductTime().now()),
      (ymd, time) => goalHost.getProductTime().input.combine(ymd, time),
    ),
  );

  function triggerKey(trigger: ReminderTrigger): string {
    return reminderTriggerKey(trigger);
  }

  function triggerLabel(trigger: ReminderTrigger): string {
    return reminderTriggerLabel(trigger, goalHost.formatProductDateTime, t);
  }

  async function saveReminderConfig(value: GoalReminderConfigDTO | null): Promise<void> {
    if (!ops.goal.value) return;
    ops.reminderConfigDraft.value = cloneReminderConfig(value);
    if (JSON.stringify(value) === JSON.stringify(ops.goal.value.reminderConfig ?? null)) return;
    await ops.updateGoalFields({ reminderConfig: value });
  }

  async function removeReminderTrigger(trigger: ReminderTrigger): Promise<void> {
    const key = reminderTriggerKey(trigger);
    const remaining = pendingReminderTriggers.value.filter(
      (item) => reminderTriggerKey(item) !== key,
    );
    await saveReminderConfig(
      remaining.length
        ? {
            enabled: true,
            triggers: remaining.map((item) => ({ ...item, enabled: true })),
          }
        : null,
    );
  }

  function openCustomReminderPicker(): void {
    customReminderMinValue.value = Number(goalHost.getProductTime().now());
    customReminderPickerOpen.value = true;
  }

  async function addCustomAbsoluteReminder(value: number): Promise<void> {
    const now = Number(goalHost.getProductTime().now());
    const rounded = Math.floor(value / 60_000) * 60_000;
    if (!Number.isFinite(rounded) || rounded <= now) return;

    const existing = pendingReminderTriggers.value;
    if (
      existing.some(
        (trigger) => trigger.type === ReminderTriggerType.AbsoluteAt && trigger.value === rounded,
      )
    ) {
      return;
    }
    if (existing.length >= 10) return;

    await saveReminderConfig({
      enabled: true,
      triggers: [
        ...existing.map((trigger) => ({ ...trigger, enabled: true })),
        { type: ReminderTriggerType.AbsoluteAt, value: rounded, enabled: true },
      ],
    });
  }

  return {
    customReminderPickerOpen,
    customReminderMinValue,
    pendingReminderTriggers,
    reminderTriggerKey: triggerKey,
    reminderTriggerLabel: triggerLabel,
    saveReminderConfig,
    removeReminderTrigger,
    openCustomReminderPicker,
    addCustomAbsoluteReminder,
  };
}
