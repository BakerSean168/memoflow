import type { CreateTaskPlanReq } from '@memoflow/task-contracts';
import { ImportanceLevel } from '@memoflow/shared-primitives';
import type { TaskUiProductTimePort } from '../task-ui-host';

/**
 * Build the quick-task create payload.
 *
 * The product "today" comes from the host, so the caller passes the resolved
 * host port explicitly: this helper runs outside any component setup scope
 * (#1677 决策 2).
 */
export function buildQuickTaskRequest(
  title: string,
  host: TaskUiProductTimePort,
): CreateTaskPlanReq {
  return {
    name: title.trim(),
    description: null,
    schedule: {
      kind: 'OneTime',
      date: host.getProductTodayYmd(),
      timing: { kind: 'AllDay' },
    },
    reminderConfig: null,
    importance: ImportanceLevel.Moderate,
    labelIds: [],
    goalBinding: null,
    checklist: [],
  };
}
