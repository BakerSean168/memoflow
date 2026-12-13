import { TaskYmdSchema } from '@memoflow/task-contracts';
import type { Ymd } from '@memoflow/shared-primitives';
import type { TaskPlanSchedule } from '../value-objects/task-plan-schedule';

/** Product calendar dates, not UTC instants. A pause only waives dates
 * once resumed: [from, resume). The resume day remains actionable. */
export interface TaskPauseWindow {
  from: Ymd;
  resume: Ymd | null;
}
export interface StoredTaskPauseWindow extends TaskPauseWindow {
  id: string;
}
export const TASK_PAUSE_ACTION = 'pause-window';

export function hasFiniteRecurrence(schedule: TaskPlanSchedule): boolean {
  const recurrence = schedule.recurrence;
  return recurrence != null && recurrence.end.kind !== 'Never';
}
export function parseTaskPauseWindow(value: unknown): TaskPauseWindow {
  if (typeof value !== 'string') throw new TypeError('Missing Task pause dates');
  const parsed = JSON.parse(value) as Record<string, unknown>;
  const from = TaskYmdSchema.parse(parsed.from);
  const resume = parsed.resume === null ? null : TaskYmdSchema.parse(parsed.resume);
  if (resume !== null && resume < from) throw new TypeError('Invalid Task pause dates');
  return { from, resume };
}
export function isPausedSlot(date: Ymd, windows: readonly TaskPauseWindow[]): boolean {
  return windows.some((w) => w.resume !== null && w.from <= date && date < w.resume);
}
