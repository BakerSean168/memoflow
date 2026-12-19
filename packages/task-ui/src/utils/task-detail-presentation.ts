/**
 * Task Detail presentation boundary (pure helpers).
 *
 * Pure projections over the Task Detail read model and the inline edit drafts:
 * no Vue reactivity, no host access, no mutations. The view and its composables
 * delegate the formatting and diffing rules here so the same rule has exactly
 * one implementation.
 */
import type { ComposerTranslation } from 'vue-i18n';
import type { GoalId, KeyResultId } from '@memoflow/goal-contracts';
import { ImportanceLevel } from '@memoflow/shared-primitives';
import {
  ReminderTimeUnit,
  TaskGoalProgressConfigurationSchema,
  TaskReminderType,
  type TaskReminderConfigDTO,
  type UpdateTaskPlanReq,
} from '@memoflow/task-contracts';
import type { TaskPlanWorkspace } from '@memoflow/task-workspace-contracts';
import type { TaskPlanViewModel } from '../components/types';
import type { TaskUiProductTimePort } from '../task-ui-host';
import {
  formatTaskReminderAbsoluteTime,
  getTaskPlanScheduleDate,
  getTaskPlanScheduleTimeDisplay,
  toTaskPlanSchedulePayload,
} from './task-plan-presentation';

/** Translator type shared with the Task presentation boundary. */
type Translate = ComposerTranslation<Record<string, never>, string>;

/** Maximum reminder triggers a plan may carry (unchanged product rule). */
const MAX_REMINDERS = 10;

/** Structural equality used to decide whether an inline edit changed a field. */
export function sameSerializedValue(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

/** Selected label ids, falling back to the expanded label projections. */
export function resolveLabelIds(vm: TaskPlanViewModel): string[] {
  return vm.labelIds ?? vm.labels?.map((label) => label.id) ?? [];
}

/** Goal binding payload derived from the view model; null when the plan has no Goal. */
export function toTaskGoalBindingPayload(vm: TaskPlanViewModel): UpdateTaskPlanReq['goalBinding'] {
  if (!vm.goalBinding?.goalId) return null;
  return {
    goalId: vm.goalBinding.goalId as GoalId,
    keyResultId: vm.goalBinding.keyResultId ? (vm.goalBinding.keyResultId as KeyResultId) : null,
    progressRule: vm.goalBinding.keyResultId
      ? TaskGoalProgressConfigurationSchema.parse(vm.goalBinding).progressRule
      : null,
  };
}

/**
 * A Key Result link without a progress rule is link-only: the Task references the
 * Key Result but never writes Goal progress for it.
 */
export function isGoalBindingLinkOnly(vm: TaskPlanViewModel | null | undefined): boolean {
  const binding = vm?.goalBinding;
  return !!binding?.keyResultId && !TaskGoalProgressConfigurationSchema.parse(binding).progressRule;
}

/** Reminder configuration of the view model, normalized to `null` when absent. */
export function resolveTaskReminderConfig(
  vm: TaskPlanViewModel | null | undefined,
): TaskReminderConfigDTO | null {
  const config = vm?.reminderConfig as unknown as TaskReminderConfigDTO | null | undefined;
  return config ?? null;
}

/** Enabled reminder triggers; a disabled configuration contributes no triggers. */
export function resolveReminderTriggers(
  config: TaskReminderConfigDTO | null,
): TaskReminderConfigDTO['triggers'] {
  return config?.enabled ? config.triggers : [];
}

/** Goal context chip text: the owner Goal title, or the availability wording. */
export function resolveGoalContextText(
  t: Translate,
  context: TaskPlanWorkspace['goalContext'],
): string {
  if (!context) return t('task.detail.goalBindingNone');
  if (context.availability === 'Available') return context.goal.goalTitle;
  return t(`task.detail.goalContext${context.availability}`);
}

/** True when the workspace resolved the linked Goal and its Key Result reference. */
export function isGoalContextAvailable(context: TaskPlanWorkspace['goalContext']): boolean {
  return context?.availability === 'Available';
}

/** Key Result title of the resolved Goal context, if any. */
export function resolveGoalContextKeyResultName(
  context: TaskPlanWorkspace['goalContext'],
): string | null {
  return context?.availability === 'Available' && context.keyResult
    ? context.keyResult.keyResultTitle
    : null;
}

/** Schedule chip text: date · time, or the neutral section title. */
export function resolveScheduleChipLabel(
  t: Translate,
  schedule: TaskPlanViewModel['schedule'] | null | undefined,
): string {
  if (!schedule) return t('task.timeConfig.title');
  return `${getTaskPlanScheduleDate(schedule)} · ${getTaskPlanScheduleTimeDisplay(t, schedule)}`;
}

/** Relative reminder unit wording. */
export function resolveReminderUnitLabel(t: Translate, unit: ReminderTimeUnit | null): string {
  if (unit === ReminderTimeUnit.Hours) return t('task.reminderSection.hours');
  if (unit === ReminderTimeUnit.Days) return t('task.reminderSection.days');
  return t('task.reminderSection.minutes');
}

/** Reminder chip wording for one configured trigger. */
export function formatReminderTriggerLabel(
  t: Translate,
  trigger: TaskReminderConfigDTO['triggers'][number],
  host: TaskUiProductTimePort,
): string {
  if (trigger.type === TaskReminderType.Absolute && trigger.absoluteTime != null) {
    return formatTaskReminderAbsoluteTime(trigger.absoluteTime, host);
  }
  if (
    trigger.type === TaskReminderType.Relative &&
    trigger.relativeValue != null &&
    trigger.relativeUnit != null
  ) {
    return t('task.detail.reminderRelative', {
      value: trigger.relativeValue,
      unit: resolveReminderUnitLabel(t, trigger.relativeUnit),
    });
  }
  return t('task.detail.reminders');
}

/**
 * Append one absolute reminder at the next full minute.
 *
 * Returns the next configuration, or `null` when the value is not a finite
 * future minute, is already configured, or the trigger budget is exhausted.
 */
export function appendAbsoluteReminderTrigger(
  existing: TaskReminderConfigDTO['triggers'],
  value: number,
  now: number,
): TaskReminderConfigDTO | null {
  const rounded = Math.floor(value / 60_000) * 60_000;
  if (!Number.isFinite(rounded) || rounded <= now) return null;
  if (
    existing.some(
      (trigger) => trigger.type === TaskReminderType.Absolute && trigger.absoluteTime === rounded,
    ) ||
    existing.length >= MAX_REMINDERS
  ) {
    return null;
  }
  return {
    enabled: true,
    triggers: [
      ...existing,
      {
        type: TaskReminderType.Absolute,
        absoluteTime: rounded,
        relativeValue: null,
        relativeUnit: null,
      },
    ],
  };
}

/**
 * Diff the edited view model against the persisted one.
 *
 * The result carries only the fields whose canonical payload changed, so an
 * inline edit never rewrites untouched plan fields.
 */
export function buildTaskPlanUpdateRequest(
  current: TaskPlanViewModel,
  next: TaskPlanViewModel,
): UpdateTaskPlanReq {
  const req: UpdateTaskPlanReq = {};

  const nextSchedule = toTaskPlanSchedulePayload(next);
  const currentSchedule = toTaskPlanSchedulePayload(current);
  if (!sameSerializedValue(nextSchedule, currentSchedule)) req.schedule = nextSchedule;

  const nextReminder = (next.reminderConfig as UpdateTaskPlanReq['reminderConfig']) ?? null;
  const currentReminder = (current.reminderConfig as UpdateTaskPlanReq['reminderConfig']) ?? null;
  if (!sameSerializedValue(nextReminder, currentReminder)) req.reminderConfig = nextReminder;

  const nextImportance = (next.importance as ImportanceLevel) ?? ImportanceLevel.Moderate;
  const currentImportance = (current.importance as ImportanceLevel) ?? ImportanceLevel.Moderate;
  if (nextImportance !== currentImportance) req.importance = nextImportance;

  const nextLabels = resolveLabelIds(next);
  const currentLabels = resolveLabelIds(current);
  if (!sameSerializedValue(nextLabels, currentLabels)) req.labelIds = nextLabels;

  const nextGoalBinding = toTaskGoalBindingPayload(next);
  const currentGoalBinding = toTaskGoalBindingPayload(current);
  if (!sameSerializedValue(nextGoalBinding, currentGoalBinding)) {
    req.goalBinding = nextGoalBinding;
  }

  if (!sameSerializedValue(next.checklist, current.checklist)) req.checklist = next.checklist;

  return req;
}
