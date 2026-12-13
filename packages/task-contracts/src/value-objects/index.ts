/**
 * Task Value Objects Export
 */

// Branded IDs（Issue #630 §2.3：Task 系 ID 真身归 task-contracts）
export type { TaskPlanId } from './task-plan-id';
export type { TaskOccurrenceId } from './task-occurrence-id';

// TaskReminderConfig
export type { TaskReminderConfig, TaskReminderConfigDTO } from './task-reminder-config';
export { TaskReminderConfigSchema } from './task-reminder-config';

// TaskGoalBinding
export type {
  GoalContributionRule,
  TaskGoalProgressRule,
  TaskGoalLinkInput,
  TaskGoalLink,
  TaskGoalLinkDTO,
  TaskGoalBinding,
  TaskGoalBindingDTO,
} from './task-goal-binding';
export {
  TaskGoalProgressRuleSchema,
  TaskGoalProgressConfigurationSchema,
  GoalContributionRuleSchema,
  TaskGoalLinkSchema,
  TaskGoalBindingSchema,
} from './task-goal-binding';
export { TaskGoalBindingTrigger } from './task-goal-binding-trigger';
export type { TaskGoalBindingTrigger as TaskGoalBindingTriggerValue } from './task-goal-binding-trigger';

// Task Plan vNext schedule algebra
export {
  TaskYmdSchema,
  TaskHmSchema,
  TaskTimingKind,
  TaskTimingSchema,
  TaskRecurrenceEndKind,
  TaskRecurrenceEndSchema,
  TaskRecurrenceSchema,
  TaskPlanScheduleKind,
  OneTimeTaskPlanScheduleSchema,
  RecurringTaskPlanScheduleSchema,
  TaskPlanScheduleSchema,
  parsePersistedTaskPlanSchedule,
} from './task-plan-schedule';
export type {
  TaskTiming,
  TaskRecurrenceEnd,
  TaskRecurrence,
  OneTimeTaskPlanSchedule,
  RecurringTaskPlanSchedule,
  TaskPlanSchedule,
} from './task-plan-schedule';

// Occurrence reality facts
export { TaskOccurrenceResultKind, TaskOccurrenceResultSchema } from './task-occurrence-result';
export type { TaskOccurrenceResult } from './task-occurrence-result';
export { TaskOccurrenceChecklistItemSchema } from './task-occurrence-checklist';
export type { TaskOccurrenceChecklistItem } from './task-occurrence-checklist';
export { TaskOccurrenceScheduleSnapshotSchema } from './task-occurrence-schedule-snapshot';
export type { TaskOccurrenceScheduleSnapshot } from './task-occurrence-schedule-snapshot';
export {
  ChecklistItemDefinitionSchema,
  TaskPlanChecklistSchema,
} from './checklist-item-definition';

// Enums
export { RecurrenceFrequency } from './recurrence-frequency';
export { DayOfWeek } from './day-of-week';
export { TaskReminderType } from './task-reminder-type';
export { ReminderTimeUnit } from './reminder-time-unit';
export { RecurrenceEndConditionType } from './recurrence-end-condition-type';
export { TaskScheduleMode } from './task-schedule-mode';

export { TaskPlanStatus } from './task-plan-status';
export { TaskPlanOutcome } from './task-plan-outcome';
export type { TaskPlanOutcome as TaskPlanOutcomeValue } from './task-plan-outcome';
export { TaskPlanCompletionPolicy } from './task-plan-completion-policy';
export type { TaskPlanCompletionPolicy as TaskPlanCompletionPolicyValue } from './task-plan-completion-policy';
export { TaskOccurrenceStatus, RETIRED_TASK_SLOT } from './task-occurrence-status';
export { TaskTimeType } from './task-time-type';
export type {
  ChecklistItemDefinition,
  ChecklistItemDefinitionDTO,
  TaskPlanChecklist,
} from './checklist-item-definition';

export { TaskGoalMeasurementSchema, type TaskGoalMeasurement } from './task-goal-binding';
