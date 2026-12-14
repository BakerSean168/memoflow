import {
  type TaskGoalBindingTrigger,
  type TaskGoalLinkInput,
  TaskGoalMeasurementSchema,
  TaskGoalProgressConfigurationSchema,
  TaskGoalRecordingMode,
  TaskOccurrenceResultKind,
  type TaskOccurrenceCompletedEvent,
  type TaskOccurrenceResult,
} from '@memoflow/task-contracts';

/** One eligibility rule for the local event outbox and deterministic recovery. */
export function taskGoalSettlement(
  context:
    | (Pick<TaskOccurrenceCompletedEvent, 'taskTitle' | 'goalMeasurement'> & {
        goalBinding: TaskGoalLinkInput | null;
      })
    | undefined,
  trigger: TaskGoalBindingTrigger,
) {
  const binding = context?.goalBinding;
  if (!context || !binding?.keyResultId) return null;
  const rule = TaskGoalProgressConfigurationSchema.parse(binding).progressRule;
  if (rule?.trigger !== trigger) return null;
  const target = {
    goalId: binding.goalId,
    keyResultId: binding.keyResultId,
    taskTitle: context.taskTitle,
  };
  if (rule.mode === 'Fixed') {
    return {
      ...target,
      recordingMode: TaskGoalRecordingMode.FixedAutomatic,
      value: rule.value,
      note: undefined,
    };
  }
  if (!context.goalMeasurement) return null;
  return {
    ...target,
    recordingMode: TaskGoalRecordingMode.PromptedUserMeasurement,
    ...TaskGoalMeasurementSchema.parse(context.goalMeasurement),
  };
}

interface SettlementOccurrence {
  id: string;
  version: number;
  deletedAt: unknown;
  result: TaskOccurrenceResult | null;
}

/** The last business fact closes the plan. Resolve equal times by stable ID,
 * never upload order. Definition edits must not advance the causal clock. */
export function planSettlementFacts(occurrences: readonly SettlementOccurrence[]) {
  let version = 0;
  let latest: SettlementOccurrence | undefined;
  for (const item of occurrences) {
    version += item.version;
    const fact = item.result;
    if (item.deletedAt != null || !fact || fact.kind === TaskOccurrenceResultKind.Missed) continue;
    if (
      !latest?.result ||
      fact.recordedAt > latest.result.recordedAt ||
      (fact.recordedAt === latest.result.recordedAt && item.id > latest.id)
    )
      latest = item;
  }
  const result = latest?.result;
  return {
    version,
    recordedAt: result?.recordedAt,
    snapshot:
      result && result.kind !== TaskOccurrenceResultKind.Missed ? result.goalSnapshot : undefined,
  };
}
