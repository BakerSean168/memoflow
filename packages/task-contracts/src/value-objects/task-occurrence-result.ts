import { z } from 'zod';
import type { GoalId, KeyResultId } from '@memoflow/goal-contracts';
import { TaskGoalMeasurementSchema, TaskGoalProgressRuleSchema } from './task-goal-binding';

// Same owner IDs and rules as TaskGoalBinding. A link is captured once, not
// both a canonical progressRule and its derived legacy contribution mirror.
// Absence explicitly means unbound; the current plan is never a substitute.
const goalSnapshot = z
  .object({
    taskTitle: z.string(),
    goalBinding: z.object({
      goalId: z.custom<GoalId>((id) => typeof id === 'string' && id.trim().length > 0),
      keyResultId: z
        .custom<KeyResultId>((id) => typeof id === 'string' && id.trim().length > 0)
        .nullable(),
      progressRule: TaskGoalProgressRuleSchema.nullable(),
    }),
    goalMeasurement: TaskGoalMeasurementSchema.optional(),
  })
  .strict()
  .optional();

export const TaskOccurrenceResultKind = {
  Completed: 'Completed',
  Missed: 'Missed',
  Skipped: 'Skipped',
} as const;
export type TaskOccurrenceResultKind =
  (typeof TaskOccurrenceResultKind)[keyof typeof TaskOccurrenceResultKind];

export const CompletedTaskOccurrenceResultSchema = z.object({
  kind: z.literal(TaskOccurrenceResultKind.Completed),
  goalSnapshot,
  recordedAt: z.number().int(),
  actualDurationMinutes: z.number().nonnegative().nullable().default(null),
  note: z.string().max(2000).nullable().default(null),
  rating: z.number().min(1).max(5).nullable().default(null),
});

export const MissedTaskOccurrenceResultSchema = z.object({
  kind: z.literal(TaskOccurrenceResultKind.Missed),
  recordedAt: z.number().int(),
  reason: z.string().max(2000).nullable().default(null),
});

export const SkippedTaskOccurrenceResultSchema = z.object({
  kind: z.literal(TaskOccurrenceResultKind.Skipped),
  goalSnapshot,
  recordedAt: z.number().int(),
  reason: z.string().max(2000).nullable().default(null),
});

export const TaskOccurrenceResultSchema = z.discriminatedUnion('kind', [
  CompletedTaskOccurrenceResultSchema,
  MissedTaskOccurrenceResultSchema,
  SkippedTaskOccurrenceResultSchema,
]);
export type TaskOccurrenceResult = z.infer<typeof TaskOccurrenceResultSchema>;
