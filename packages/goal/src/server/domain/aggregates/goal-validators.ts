import { addYmdDays } from '@memoflow/time';
import {
  ReminderTriggerType,
  goalTimeframeEndBoundary,
  goalTimeframeStartBoundary,
} from '@memoflow/goal-contracts';
import type { GoalReminderConfigDTO, GoalTimeframe } from '@memoflow/goal-contracts';
import {
  GoalInvalidPlanningWindowError,
  GoalInvalidReminderWindowError,
  GoalNameRequiredError,
  GoalNameTooLongError,
  KeyResultWeightInvalidError,
} from '../value-objects';

/** Validate the Goal title. */
export function validateTitle(title: string): void {
  const trimmed = title.trim();
  if (trimmed.length === 0) {
    throw new GoalNameRequiredError();
  }
  if (trimmed.length > 80) {
    throw new GoalNameTooLongError(80);
  }
}

/** Validate the short Goal identity summary. */
export function validateSummary(summary: string | null): void {
  if (summary !== null && summary.length > 255) {
    throw new Error('Goal summary must not exceed 255 characters');
  }
}

export function validateDescription(description: string | null): void {
  if (description !== null && description.length > 10000) {
    throw new Error('Goal description must not exceed 10000 characters');
  }
}

/** Semantic start may overlap a coarse target period, but cannot begin after it ends. */
export function validatePlanningWindow(
  start: GoalTimeframe | null | undefined,
  target: GoalTimeframe | null | undefined,
): void {
  if (start == null || target == null) return;
  const startBoundary = goalTimeframeStartBoundary(start);
  const targetEndBoundary = goalTimeframeEndBoundary(target);
  if (startBoundary > targetEndBoundary) {
    throw new GoalInvalidPlanningWindowError(startBoundary, targetEndBoundary);
  }
}

/** Target-relative reminders must not fire before the Goal starts. */
export function validateReminderWindow(
  start: GoalTimeframe | null | undefined,
  target: GoalTimeframe | null | undefined,
  config: GoalReminderConfigDTO | null | undefined,
): void {
  if (start == null || target == null || !config?.enabled) return;
  const startBoundary = goalTimeframeStartBoundary(start);
  const targetEndBoundary = goalTimeframeEndBoundary(target);
  for (const trigger of config.triggers) {
    if (!trigger.enabled || trigger.type !== ReminderTriggerType.RemainingDays) continue;
    const reminderBoundary = addYmdDays(targetEndBoundary, -trigger.value);
    if (reminderBoundary < startBoundary) {
      throw new GoalInvalidReminderWindowError(reminderBoundary, startBoundary);
    }
  }
}

export function sameTimeframe(left: GoalTimeframe | null, right: GoalTimeframe | null): boolean {
  if (left === null || right === null) return left === right;
  return (
    left.kind === right.kind && goalTimeframeEndBoundary(left) === goalTimeframeEndBoundary(right)
  );
}

/** Validate key-result weight. */
export function validateKeyResultWeight(weight: number): void {
  if (!Number.isInteger(weight) || weight < 1 || weight > 5) {
    throw new KeyResultWeightInvalidError(weight);
  }
}
