// ──────────────────────────────────────────────
// Goal — Core vNext Direction + Measurement
// ──────────────────────────────────────────────

import { column, Table } from '@powersync/common';
import { versionedTable } from './table-factory';

/** Transitional local occurrence ledger, promoted only after cloud retirement. */
export const goal_local_reminder_plans = new Table(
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

export const goal_local_reminder_cutovers = new Table(
  { identity_id: column.text, cutover_at: column.integer },
  { localOnly: true },
);

export const goals = versionedTable({
  identity_id: column.text,
  name: column.text,
  summary: column.text,
  description: column.text,
  status: column.text,
  start_kind: column.text,
  start_date: column.text,
  target_kind: column.text,
  target_end_date: column.text,
  completed_at: column.text,
  archived_at: column.text,
  sort_order: column.integer,
  reminder_config: column.text,
  version: column.integer,
  created_at: column.text,
  updated_at: column.text,
  deleted_at: column.text,
});

export const key_results = new Table({
  identity_id: column.text,
  goal_id: column.text,
  title: column.text,
  description: column.text,
  aggregation_method: column.text,
  initial_value: column.real,
  tracking_base_value: column.real,
  target_value: column.real,
  current_value: column.real,
  target_kind: column.text,
  target_end_date: column.text,
  unit: column.text,
  weight: column.real,
  order: column.integer,
  created_at: column.text,
  updated_at: column.text,
});

export const goal_records = new Table({
  authorship: column.text,
  identity_id: column.text,
  goal_id: column.text,
  key_result_id: column.text,
  value: column.real,
  note: column.text,
  source_type: column.text,
  source_id: column.text,
  source_version: column.integer,
  retracted_at: column.text,
  recorded_at: column.text,
  created_at: column.text,
  updated_at: column.text,
});

// Causal retraction marker for a task contribution source (ADR-128).
// Append-only fact: written even before the contribution record arrives.
export const goal_contribution_retractions = new Table({
  identity_id: column.text,
  source_type: column.text,
  source_id: column.text,
  source_version: column.integer,
  retracted_at: column.text,
  created_at: column.text,
  updated_at: column.text,
});

export const goal_reviews = new Table({
  identity_id: column.text,
  goal_id: column.text,
  reflection: column.text,
  challenges: column.text,
  adjustments: column.text,
  system_context: column.text,
  reviewed_at: column.text,
  created_at: column.text,
  updated_at: column.text,
});

export const key_result_weight_snapshots = new Table({
  identity_id: column.text,
  goal_id: column.text,
  key_result_id: column.text,
  old_weight: column.real,
  new_weight: column.real,
  weight_delta: column.real,
  snapshot_time: column.text,
  trigger: column.text,
  reason: column.text,
  operator_id: column.text,
  created_at: column.text,
});

/**
 * Local-only durable operation receipts for Goal mutations (completion / archive).
 * Persisted in SQLite to guarantee idempotency across process restarts.
 */
export const goal_operation_receipts = new Table(
  {
    connection_id: column.text,
    capability: column.text,
    input_digest: column.text,
    result_json: column.text,
    idempotency_key: column.text,
    operation_id: column.text,
    identity_id: column.text,
    source: column.text,
    occurrence_key: column.text,
    status: column.text,
    created_at: column.text,
  },
  { localOnly: true },
);
