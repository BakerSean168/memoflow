// ──────────────────────────────────────────────
// Task
// ──────────────────────────────────────────────

import { column, Table } from '@powersync/common';
import { versionedTable } from './table-factory';

/** Transitional local occurrence ledger, promoted only after cloud retirement. */
export const task_local_reminder_plans = new Table(
  {
    identity_id: column.text,
    plan_id: column.text,
    occurrence_key: column.text,
    schedule_revision: column.text,
    due_at: column.integer,
    state: column.text,
  },
  { localOnly: true, indexes: { identity_plan: ['identity_id', 'plan_id'] } },
);

export const task_local_reminder_cutovers = new Table(
  { identity_id: column.text, cutover_at: column.integer },
  { localOnly: true },
);

export const task_plans = versionedTable({
  identity_id: column.text,
  name: column.text,
  description: column.text,
  status: column.text,
  outcome: column.text,
  completion_policy: column.text,
  closed_at: column.text,
  archived_at: column.text,
  abandoned_reason: column.text,
  importance: column.text,
  schedule: column.text, // JSON: TaskPlanSchedule
  reminder_config: column.text, // JSON: TaskReminderConfig
  goal_id: column.text, // FK via key_result_id relation
  key_result_id: column.text, // FK
  goal_progress_mode: column.text,
  goal_suggested_value: column.real,
  goal_record_value: column.real,
  goal_progress_trigger: column.text,
  checklist: column.text, // JSON
  version: column.integer,
  created_at: column.text,
  updated_at: column.text,
  deleted_at: column.text,
});

export const task_occurrences = versionedTable(
  {
    plan_id: column.text, // FK to TaskPlan
    identity_id: column.text,
    occurrence_key: column.text,
    schedule_date: column.text, // Ymd
    schedule_timing: column.text, // JSON: TaskTiming
    importance_snapshot: column.text,
    status: column.text,
    actual_start_at: column.text,
    result: column.text, // JSON: TaskOccurrenceResult
    checklist_state: column.text, // JSON: TaskOccurrenceChecklistItem[]
    version: column.integer,
    created_at: column.text,
    updated_at: column.text,
    deleted_at: column.text,
  },
  ['status'],
);

export const task_plan_history = new Table({
  identity_id: column.text,
  plan_id: column.text, // FK
  action: column.text,
  changes: column.text, // JSON
  created_at: column.text,
});
