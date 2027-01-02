import {
  createPublicFailure,
  defineFailureRegistry,
  EmptyFailureDetailsSchema,
  FailureCategories,
} from '@memoflow/transport-contracts/result';

const validation = {
  category: FailureCategories.Validation,
  details: EmptyFailureDetailsSchema,
  retryHint: { kind: 'not_retryable' },
} as const;
const conflict = { ...validation, category: FailureCategories.Conflict } as const;
const notFound = { ...validation, category: FailureCategories.NotFound } as const;

// Application-owned interpretation of the existing Task domain codes. This keeps
// custom codes from becoming HTTP 500 simply because the generic transport lacks them.
const TaskWriteFaultRegistry = defineFailureRegistry({
  TASK_PLAN_NOT_FOUND: { ...notFound, telemetry: 'task_plan_not_found' },
  INVALID_TASK_PLAN_STATE: { ...conflict, telemetry: 'invalid_task_plan_state' },
  TASK_PLAN_ARCHIVED: { ...conflict, telemetry: 'task_plan_archived' },
  DUPLICATE_CHECKLIST_ITEM_ID: { ...validation, telemetry: 'duplicate_checklist_item_id' },
  INVALID_GOAL_BINDING: { ...validation, telemetry: 'invalid_goal_binding' },
  INVALID_DATE_RANGE: { ...validation, telemetry: 'invalid_date_range' },
  OCCURRENCE_GENERATION_FAILED: {
    ...validation,
    category: FailureCategories.Internal,
    telemetry: 'occurrence_generation_failed',
  },
  TASK_OCCURRENCE_NOT_FOUND: { ...notFound, telemetry: 'task_occurrence_not_found' },
  TASK_OCCURRENCE_ALREADY_COMPLETED: {
    ...conflict,
    telemetry: 'task_occurrence_already_completed',
  },
});

export function taskWriteFailureFor(code: string) {
  const failureCode = code.toUpperCase();
  if (!Object.prototype.hasOwnProperty.call(TaskWriteFaultRegistry, failureCode)) return undefined;
  return createPublicFailure(
    TaskWriteFaultRegistry,
    failureCode as keyof typeof TaskWriteFaultRegistry,
    {},
  );
}
