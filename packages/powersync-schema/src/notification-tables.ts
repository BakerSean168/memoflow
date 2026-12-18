// ──────────────────────────────────────────────
// Notification
// ──────────────────────────────────────────────

import { column, Table } from '@powersync/common';
import { versionedTable } from './table-factory';

// Dormant requested queue for the explicit Routine local notification scope.
// Keep the shared durable envelope fields so the existing worker can consume it
// through a fixed table mapping without uploading device delivery work.
export const routine_local_notification_requested_outbox = new Table(
  {
    aggregate_type: column.text,
    aggregate_id: column.text,
    message_type: column.text,
    payload_json: column.text,
    status: column.text,
    attempts: column.integer,
    owner_token: column.text,
    claim_id: column.text,
    fencing_token: column.integer,
    lease_expires_at: column.text,
    last_heartbeat_at: column.text,
    last_error: column.text,
    next_retry_at: column.text,
    identity_id: column.text,
    idempotency_key: column.text,
    created_at: column.text,
    updated_at: column.text,
    correlation_id: column.text,
    causation_id: column.text,
    schema_version: column.integer,
    dispatched_at: column.text,
  },
  { localOnly: true },
);

// Dormant Routine local-v2 tables; activation belongs to the local storage adapter.
export const routine_local_notifications = new Table(
  {
    identity_id: column.text,
    type: column.text,
    category: column.text,
    workflow_key: column.text,
    topic: column.text,
    idempotency_key: column.text,
    title: column.text,
    content: column.text,
    importance: column.text,
    urgency: column.text,
    related_entity_type: column.text,
    related_entity_id: column.text,
    metadata: column.text, // JSON
    actions: column.text, // JSON
    navigation_intent: column.text, // JSON
    correlation_id: column.text,
    causation_id: column.text,
    read_at: column.text,
    expires_at: column.text,
    version: column.integer,
    created_at: column.text,
    updated_at: column.text,
    deleted_at: column.text,
    archived_at: column.text,
    is_read: column.integer, // boolean
  },
  { localOnly: true },
);

export const routine_local_notification_delivery_decisions = new Table(
  {
    identity_id: column.text,
    notification_id: column.text,
    channel: column.text,
    outcome: column.text,
    reason: column.text,
    preference_source: column.text,
    retry_at: column.text,
    created_at: column.text,
    updated_at: column.text,
  },
  { localOnly: true },
);

export const routine_local_notification_dispatch_outbox = new Table(
  {
    identity_id: column.text,
    notification_id: column.text, // FK
    source: column.text,
    occurrence_key: column.text,
    channel: column.text,
    payload_json: column.text, // JSON
    idempotency_key: column.text,
    status: column.text,
    attempt: column.integer,
    owner_token: column.text,
    claim_id: column.text,
    fencing_token: column.integer,
    lease_expires_at: column.text,
    last_heartbeat_at: column.text,
    heartbeat_interval_ms: column.integer,
    last_error: column.text,
    next_retry_at: column.text,
    dead_letter_at: column.text,
    correlation_id: column.text,
    causation_id: column.text,
    attempts_history_json: column.text, // JSON
    created_at: column.text,
    updated_at: column.text,
    finished_at: column.text,
  },
  { localOnly: true },
);

export const notifications = versionedTable({
  identity_id: column.text,
  type: column.text,
  category: column.text,
  workflow_key: column.text,
  topic: column.text,
  idempotency_key: column.text,
  title: column.text,
  content: column.text,
  importance: column.text,
  urgency: column.text,
  related_entity_type: column.text,
  related_entity_id: column.text,
  metadata: column.text, // JSON
  actions: column.text, // JSON
  navigation_intent: column.text, // JSON
  correlation_id: column.text,
  causation_id: column.text,
  read_at: column.text,
  expires_at: column.text,
  version: column.integer,
  created_at: column.text,
  updated_at: column.text,
  deleted_at: column.text,
  archived_at: column.text,
  is_read: column.integer, // boolean
  desktop_historic: column.integer,
});

export const notification_delivery_decisions = new Table({
  identity_id: column.text,
  notification_id: column.text,
  channel: column.text,
  outcome: column.text,
  reason: column.text,
  preference_source: column.text,
  retry_at: column.text,
  created_at: column.text,
  updated_at: column.text,
});

// Durable dispatch outbox (desktop durable worker; consumed with W0 lease semantics)
export const notification_dispatch_outbox = new Table({
  identity_id: column.text,
  notification_id: column.text, // FK
  source: column.text,
  occurrence_key: column.text,
  channel: column.text,
  payload_json: column.text, // JSON
  idempotency_key: column.text,
  status: column.text,
  attempt: column.integer,
  owner_token: column.text,
  claim_id: column.text,
  fencing_token: column.integer,
  lease_expires_at: column.text,
  last_heartbeat_at: column.text,
  heartbeat_interval_ms: column.integer,
  last_error: column.text,
  next_retry_at: column.text,
  dead_letter_at: column.text,
  correlation_id: column.text,
  causation_id: column.text,
  attempts_history_json: column.text, // JSON
  created_at: column.text,
  updated_at: column.text,
  finished_at: column.text,
});

// Durable desktop transport delivery receipts / acknowledgments
export const desktop_delivery_acks = new Table(
  {
    idempotency_key: column.text,
    status: column.text,
    ack_id: column.text,
    payload_json: column.text,
    error: column.text,
    created_at: column.text,
    updated_at: column.text,
  },
  { localOnly: true },
);

export const routine_local_desktop_delivery_acks = new Table(
  {
    idempotency_key: column.text,
    status: column.text,
    ack_id: column.text,
    payload_json: column.text,
    error: column.text,
    created_at: column.text,
    updated_at: column.text,
  },
  { localOnly: true },
);

export const notification_interactions = new Table({
  idempotency_key: column.text,
  identity_id: column.text,
  notification_id: column.text,
  action_key: column.text,
  action_kind: column.text,
  occurred_at: column.text,
  command_receipt_id: column.text,
  outcome: column.text,
  correlation_id: column.text,
  causation_id: column.text,
});

export const notification_sync_events = new Table(
  {
    identity_id: column.text,
    request_id: column.text,
    kind: column.text,
    event_json: column.text,
    created_at: column.text,
    stream_position: column.integer,
    legacy_fact_key: column.text,
  },
  { indexes: { identity_request: ['identity_id', 'request_id'] } },
);

export const notification_desktop_cutovers = new Table({
  protocol_version: column.integer,
  watermark: column.integer,
  mode: column.text,
  task_reminder_cutover_at: column.text,
  task_reminder_resume_watermark: column.integer,
  task_reminders_local: column.integer,
  goal_reminder_cutover_at: column.text,
  goal_reminder_resume_watermark: column.integer,
  goal_reminders_local: column.integer,
});

export const profile_import_owner_presence = new Table(
  {
    identity_id: column.text,
    owner: column.text,
    coverage_version: column.integer,
    present: column.integer,
  },
  { indexes: { identity_owner: ['identity_id', 'owner'] } },
);

export const profile_import_account_revisions = new Table({
  revision: column.integer,
  coverage_version: column.integer,
});

export const profile_import_sync_receipts = new Table(
  {
    identity_id: column.text,
    protocol_version: column.integer,
    batch_id: column.text,
    source_digest: column.text,
    operations_digest: column.text,
    expected_revision: column.integer,
    accepted_revision: column.integer,
    operation_count: column.integer,
  },
  { indexes: { identity_batch: ['identity_id', 'batch_id'] } },
);

// One encrypted, local-only journal per import operation. It has no upload
// trigger; only the explicit conditional PowerSync connector can send a batch.
export const profile_import_local_intents = new Table(
  { encrypted_intent: column.text },
  { localOnly: true },
);

export const task_reminder_consumptions = new Table(
  {
    identity_id: column.text,
    plan_id: column.text,
    occurrence_id: column.text,
    occurrence_key: column.text,
    schedule_revision: column.text,
    due_at: column.integer,
  },
  { indexes: { identity_plan: ['identity_id', 'plan_id'] } },
);

export const goal_reminder_consumptions = new Table(
  {
    identity_id: column.text,
    goal_id: column.text,
    schedule_revision: column.text,
    due_at: column.integer,
    trigger_type: column.text,
    trigger_value: column.real,
  },
  { indexes: { identity_goal: ['identity_id', 'goal_id'] } },
);

export const notification_desktop_sync_receipts = new Table(
  { identity_id: column.text, request_id: column.text, state: column.text },
  { localOnly: true, indexes: { identity_request: ['identity_id', 'request_id'] } },
);

export const notification_desktop_interactions = new Table(
  {
    idempotency_key: column.text,
    identity_id: column.text,
    notification_id: column.text,
    action_key: column.text,
    action_kind: column.text,
    occurred_at: column.text,
    command_receipt_id: column.text,
    outcome: column.text,
    correlation_id: column.text,
    causation_id: column.text,
  },
  { localOnly: true, indexes: { identity_notification: ['identity_id', 'notification_id'] } },
);

export const notification_preferences = versionedTable({
  identity_id: column.text,
  global_channels: column.text, // JSON Partial<Record<channel, boolean>>
  workflow_overrides: column.text, // JSON workflowKey -> channel overrides
  quiet_hours: column.text, // Product-Time aware JSON QuietHours
  version: column.integer,
  created_at: column.text,
  updated_at: column.text,
  deleted_at: column.text,
});
