/**
 * Task Detail occurrence actions.
 *
 * The detail surface renders a bounded slice of the plan's occurrences and lets
 * the user act on each row. This composable owns that action coordinator (one
 * in-flight action per surface, Prompt measurement gate, post-success refresh)
 * and re-exposes its handlers under the view's wording.
 */
import type { Ref } from 'vue';
import type { TaskPlanClientDTO } from '@memoflow/task-contracts';
import { useTaskOccurrences } from './useTaskOccurrences';
import { useTaskOccurrenceActionCoordinator } from './useTaskOccurrenceActionCoordinator';

export interface TaskDetailOccurrenceOptions {
  /** Persisted plan DTO; its Goal binding drives the completion measurement gate. */
  currentTemplate: Ref<TaskPlanClientDTO | null>;
  refetchWorkspace: () => Promise<unknown>;
}

export function useTaskDetailOccurrences(options: TaskDetailOccurrenceOptions) {
  const occurrenceOperations = useTaskOccurrences();
  const actionCoordinator = useTaskOccurrenceActionCoordinator({
    operations: occurrenceOperations,
    resolveGoalBinding: () => options.currentTemplate.value?.goalBinding,
    afterSuccess: () => options.refetchWorkspace(),
  });
  const {
    busyOccurrenceId,
    requestComplete: completeOccurrence,
    requestUncomplete: uncompleteOccurrence,
    requestMissed: markOccurrenceMissed,
    requestSkip: skipOccurrence,
    requestChecklistChange: setOccurrenceChecklistItem,
  } = actionCoordinator;

  return {
    actionCoordinator,
    busyOccurrenceId,
    completeOccurrence,
    uncompleteOccurrence,
    markOccurrenceMissed,
    skipOccurrence,
    setOccurrenceChecklistItem,
  };
}
