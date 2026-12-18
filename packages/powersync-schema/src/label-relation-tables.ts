// ──────────────────────────────────────────────
// Shared Labels (ADR-054) and Shared Relations (ADR-069 / ADR-090)
// ──────────────────────────────────────────────

import { column, Table } from '@powersync/common';

export const labels = new Table({
  identity_id: column.text,
  name: column.text,
  normalized_name: column.text,
  color: column.text,
  created_at: column.text,
  updated_at: column.text,
});

// The link row's canonical identity is the composite business key
// (identity, subject, label). A real PowerSync DELETE carries no `data`, so the
// server can only resolve the business key from the tracked previous values.
export const goal_labels = new Table(
  {
    identity_id: column.text,
    goal_id: column.text,
    label_id: column.text,
  },
  { trackPrevious: { columns: ['goal_id', 'label_id'] } },
);

export const task_labels = new Table(
  {
    identity_id: column.text,
    task_plan_id: column.text,
    label_id: column.text,
  },
  { trackPrevious: { columns: ['task_plan_id', 'label_id'] } },
);

export const relations = new Table({
  identity_id: column.text,
  subject_type: column.text,
  subject_id: column.text,
  relation_type: column.text,
  object_type: column.text,
  object_id: column.text,
  created_at: column.text,
  updated_at: column.text,
});
