// ──────────────────────────────────────────────
// Schedule
// ──────────────────────────────────────────────

import { column, Table } from '@powersync/common';
import { versionedTable } from './table-factory';

export const schedules = versionedTable({
  identity_id: column.text,
  title: column.text,
  description: column.text,
  range_kind: column.text,
  timed_start: column.text,
  timed_end: column.text,
  all_day_start: column.text,
  all_day_end: column.text,
  // Transitional P4-2301B projection cache only; not CalendarEntry aggregate truth.
  location: column.text,
  attendees: column.text, // JSON
  version: column.integer,
  created_at: column.text,
  updated_at: column.text,
});

export const scheduling_reconcile_operations = new Table({
  identity_id: column.text,
  owner_type: column.text,
  owner_id: column.text,
  status: column.text,
  desired_count: column.integer,
  created_count: column.integer,
  updated_count: column.integer,
  deleted_count: column.integer,
  unchanged_count: column.integer,
  failure_code: column.text,
  failure_message: column.text,
  failure_retryable: column.integer,
  started_at: column.text,
  finished_at: column.text,
  created_at: column.text,
});

// Execute intent changes against the lease and revision the desktop actually saw.
export const scheduled_invocations = new Table(
  {
    identity_id: column.text,
    owner_type: column.text,
    owner_id: column.text,
    scheduling_key: column.text,
    handler_key: column.text,
    payload_version: column.integer,
    payload: column.text,
    run_at: column.text,
    source_revision: column.text,
    retry_enabled: column.integer,
    max_retries: column.integer,
    initial_delay_ms: column.integer,
    max_delay_ms: column.integer,
    backoff_multiplier: column.real,
    priority: column.text,
    timeout_ms: column.integer,
    status: column.text,
    attempt_count: column.integer,
    next_attempt_at: column.text,
    claim_token: column.text,
    claim_expires_at: column.text,
    fencing_token: column.integer,
    name: column.text,
    tags: column.text,
    created_at: column.text,
    updated_at: column.text,
  },
  {
    trackPrevious: {
      columns: [
        'status',
        'attempt_count',
        'claim_token',
        'claim_expires_at',
        'fencing_token',
        'source_revision',
        'run_at',
        'next_attempt_at',
      ],
    },
  },
);

export const invocation_attempts = new Table({
  identity_id: column.text,
  invocation_id: column.text,
  attempt_number: column.integer,
  started_at: column.text,
  finished_at: column.text,
  outcome: column.text,
  result: column.text,
  failure_code: column.text,
  failure_message: column.text,
  failure_retryable: column.integer,
  worker_id: column.text,
  claim_token: column.text,
  fencing_token: column.integer,
  created_at: column.text,
});

export const schedule_domain_event_outbox = new Table(
  {
    identity_id: column.text,
    schedule_id: column.text,
    event_type: column.text,
    payload: column.text,
    status: column.text,
    attempts: column.integer,
    claim_token: column.text,
    claimed_at: column.text,
    next_attempt_at: column.text,
    published_at: column.text,
    last_error: column.text,
    idempotency_key: column.text,
    created_at: column.text,
    updated_at: column.text,
  },
  { localOnly: true },
);
