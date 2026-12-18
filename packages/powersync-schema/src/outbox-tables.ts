// ──────────────────────────────────────────────
// Desktop-local dispatch queues
// ──────────────────────────────────────────────

import { column, Table } from '@powersync/common';

// Desktop-local goal-progress dispatch queue. The desktop owns its own
// dispatcher and the server owns the Prisma outbox (keyed by event_id), so this
// table must never enter the upload surface: uploading it produced a generic
// upsert by `id` against a model without that column and blocked every batch.
export const task_goal_outbox = new Table(
  {
    identity_id: column.text,
    task_occurrence_id: column.text,
    task_plan_id: column.text,
    goal_id: column.text,
    key_result_id: column.text,
    settlement_key: column.text,
    occurred_at_ms: column.integer,
    payload: column.text,
    status: column.text,
    attempts: column.integer,
    available_at: column.text,
    last_error: column.text,
    dispatched_at: column.text,
    created_at: column.text,
    updated_at: column.text,
  },
  { localOnly: true },
);
