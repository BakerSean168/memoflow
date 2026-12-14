/**
 * PowerSync Client-Side Schema
 *
 * Defines the SQLite column types for every synced table.
 * This is the single source of truth for the client-side schema,
 * shared by both Desktop (@powersync/node) and Web (@powersync/web).
 *
 * Column type mapping from Prisma/Postgres:
 *   String / DateTime / Json / Enum → column.text
 *   Int / Boolean                    → column.integer
 *   Float                            → column.real
 *   BigInt                           → column.integer
 *   String[]                         → column.text  (JSON-serialised array)
 *
 * Notes:
 *   - PowerSync auto-provides the `id` column (TEXT PRIMARY KEY) — do NOT define it.
 *   - Relation fields are omitted — only scalar/FK columns are defined.
 *   - `@@map` names are used as table keys (snake_case SQL names).
 */

import { column, type ColumnsType, Schema, Table } from '@powersync/common';

// PowerSync DELETE has no data payload. Capture its base at the SQLite
// mutation, not at upload time when the row is already gone.
function versionedTable<C extends ColumnsType>(
  columns: C,
  extraColumns: (keyof C & string)[] = [],
) {
  return new Table(columns, {
    trackPrevious: { columns: ['identity_id', 'version', ...extraColumns] },
  });
}

// ──────────────────────────────────────────────
// Account
// ──────────────────────────────────────────────

// The Account row is this device's local identity truth: sync rules never
// stream it, and cloud profile delivery goes through account_profile_sync_*.
// Declaring it local-only keeps the bootstrap row out of the upload queue, so
// it cannot pin the first user_data checkpoint as un-applied local data.
const accounts = new Table(
  {
    status: column.text,
    profile: column.text, // JSON
    created_at: column.text, // DateTime
    updated_at: column.text, // DateTime
    closed_at: column.text, // DateTime
  },
  { localOnly: true },
);

/**
 * Coalesced local intent for projecting the registered Profile display data
 * to the cloud Account API. The Account row remains the local source of truth;
 * this table only records that the latest projection still needs delivery.
 */
const account_profile_sync_outbox = new Table(
  {
    owner_id: column.text,
    revision: column.integer,
    requested_at: column.integer,
  },
  { localOnly: true },
);

/**
 * Last successfully delivered account profile used to derive a field-level
 * pending list while `account_profile_sync_outbox` only records a revision.
 * `synced_at` is null for the pre-edit baseline written before the first
 * successful flush.
 */
const account_profile_sync_snapshot = new Table(
  {
    owner_id: column.text,
    nickname: column.text,
    bio: column.text,
    avatar_url: column.text,
    synced_at: column.integer,
  },
  { localOnly: true },
);

/**
 * Persisted cloud-avatar delivery intent. A local avatar edit bumps
 * `pending_revision` and must reach `PUT /accounts/me/avatar`; a receipt may
 * only clear `pending` for the revision it actually pushed. The row lives in
 * the Profile database so the offline-change guard can prove, after a restart
 * or after the Profile is closed, that an avatar is still unsynced.
 */
const account_profile_avatar_sync = new Table(
  {
    owner_id: column.text,
    pending: column.integer,
    pending_revision: column.integer,
    last_synced_at: column.integer,
    last_aligned_at: column.integer,
  },
  { localOnly: true },
);

/**
 * Local-only marker set BEFORE a cloud account-close request starts (the
 * requested/revoking window where the remote Account row is still Active).
 * Local new-work entrypoints (AI / scheduler / use-cases) fail-closed against
 * this marker so the device stops creating work the moment the user initiates
 * close, not only after the cloud saga completes.
 */
const account_closure_requested = new Table(
  {
    identity_id: column.text,
    requested_at: column.integer,
  },
  { localOnly: true },
);

// ──────────────────────────────────────────────
// Settings
// ──────────────────────────────────────────────

const user_preference_records = new Table(
  {
    identity_id: column.text,
    namespace: column.text,
    payload: column.text, // JSON
    revision: column.integer,
    created_at: column.text,
    updated_at: column.text,
  },
  // Uplink revision recovery needs the pre-edit payload to replay only the
  // user's local intent onto the server's latest namespace baseline.
  { trackPrevious: true },
);

// ──────────────────────────────────────────────
// Goal — Core vNext Direction + Measurement
// ──────────────────────────────────────────────

/** Transitional local occurrence ledger, promoted only after cloud retirement. */
const goal_local_reminder_plans = new Table(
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
const goal_local_reminder_cutovers = new Table(
  { identity_id: column.text, cutover_at: column.integer },
  { localOnly: true },
);

const goals = versionedTable({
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

const key_results = new Table({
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

const goal_records = new Table({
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
const goal_contribution_retractions = new Table({
  identity_id: column.text,
  source_type: column.text,
  source_id: column.text,
  source_version: column.integer,
  retracted_at: column.text,
  created_at: column.text,
  updated_at: column.text,
});

const goal_reviews = new Table({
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

const key_result_weight_snapshots = new Table({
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

// ──────────────────────────────────────────────
// Task
// ──────────────────────────────────────────────

/** Transitional local occurrence ledger, promoted only after cloud retirement. */
const task_local_reminder_plans = new Table(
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
const task_local_reminder_cutovers = new Table(
  { identity_id: column.text, cutover_at: column.integer },
  { localOnly: true },
);

const task_plans = versionedTable({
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

const task_occurrences = versionedTable(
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

const task_plan_history = new Table({
  identity_id: column.text,
  plan_id: column.text, // FK
  action: column.text,
  changes: column.text, // JSON
  created_at: column.text,
});

// ──────────────────────────────────────────────
// Shared Labels (ADR-054)
// ──────────────────────────────────────────────

const labels = new Table({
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
const goal_labels = new Table(
  {
    identity_id: column.text,
    goal_id: column.text,
    label_id: column.text,
  },
  { trackPrevious: { columns: ['goal_id', 'label_id'] } },
);

const task_labels = new Table(
  {
    identity_id: column.text,
    task_plan_id: column.text,
    label_id: column.text,
  },
  { trackPrevious: { columns: ['task_plan_id', 'label_id'] } },
);

// ──────────────────────────────────────────────
// Shared Relations (ADR-069 / ADR-090)
// ──────────────────────────────────────────────

const relations = new Table({
  identity_id: column.text,
  subject_type: column.text,
  subject_id: column.text,
  relation_type: column.text,
  object_type: column.text,
  object_id: column.text,
  created_at: column.text,
  updated_at: column.text,
});

// ──────────────────────────────────────────────
// Schedule
// ──────────────────────────────────────────────

const schedules = versionedTable({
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

const scheduling_reconcile_operations = new Table({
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
const scheduled_invocations = new Table(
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

const invocation_attempts = new Table({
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

const schedule_domain_event_outbox = new Table(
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

// ──────────────────────────────────────────────
// Routine Coach vNext
// ──────────────────────────────────────────────

const routine_definitions = versionedTable({
  identity_id: column.text,
  name: column.text,
  description: column.text,
  enabled: column.integer,
  trigger_json: column.text,
  activated_at: column.text,
  version: column.integer,
  created_at: column.text,
  updated_at: column.text,
});

const routine_preferences = versionedTable({
  identity_id: column.text,
  global_enabled: column.integer,
  version: column.integer,
  created_at: column.text,
  updated_at: column.text,
});

const routine_profiles = versionedTable({
  identity_id: column.text,
  name: column.text,
  description: column.text,
  enabled: column.integer,
  version: column.integer,
  created_at: column.text,
  updated_at: column.text,
});

const routine_profile_memberships = versionedTable(
  {
    identity_id: column.text,
    profile_id: column.text,
    routine_id: column.text,
    enabled: column.integer,
    version: column.integer,
    created_at: column.text,
    updated_at: column.text,
  },
  ['profile_id', 'routine_id'],
);

const routine_local_occurrences = new Table({
  identity_id: column.text,
  device_id: column.text,
  routine_id: column.text,
  occurrence_key: column.text,
  scheduled_for: column.text,
  source_revision: column.text,
  trigger_kind: column.text,
  became_due_at: column.text,
  resolution_state: column.text,
  resolved_at: column.text,
  resolution_kind: column.text,
  resolution_reason: column.text,
  schedule_revision: column.text,
  authority_epoch: column.text,
  origin: column.text,
  notification_enqueue_state: column.text,
  created_at: column.text,
  updated_at: column.text,
});

const routine_local_runtime_state = new Table({
  identity_id: column.text,
  device_id: column.text,
  routine_id: column.text,
  schedule_revision: column.text,
  authority_epoch: column.text,
  cursor_json: column.text,
  accumulated_state_json: column.text,
  cutover_marker_json: column.text,
  notification_recovery_cursor: column.text,
  projection_recovery_cursor: column.text,
  updated_at: column.text,
});

const routine_occurrences = new Table({
  identity_id: column.text,
  routine_id: column.text,
  source: column.text,
  occurrence_key: column.text,
  scheduled_for: column.text,
  source_revision: column.text,
  idempotency_key: column.text,
  status: column.text,
  trigger_kind: column.text,
  became_due_at: column.text,
  resolution_state: column.text,
  resolved_at: column.text,
  resolution_kind: column.text,
  resolution_reason: column.text,
  attempt: column.integer,
  owner_token: column.text,
  claim_id: column.text,
  fencing_token: column.integer,
  lease_expires_at: column.text,
  last_error: column.text,
  next_retry_at: column.text,
  dead_letter_at: column.text,
  correlation_id: column.text,
  causation_id: column.text,
  history_json: column.text,
  next_occurrence_at: column.text,
  created_at: column.text,
  updated_at: column.text,
  finished_at: column.text,
});

const routine_interactions = new Table({
  idempotency_key: column.text,
  identity_id: column.text,
  routine_id: column.text,
  occurrence_key: column.text,
  action: column.text,
  acted_at: column.text,
  response_latency_ms: column.integer,
  snooze_duration_ms: column.integer,
  metadata_json: column.text,
  created_at: column.text,
});

const routine_temporary_overrides = versionedTable(
  {
    identity_id: column.text,
    routine_id: column.text,
    override_json: column.text,
    version: column.integer,
    created_at: column.text,
    updated_at: column.text,
  },
  ['routine_id'],
);

const routine_protocol_definitions = versionedTable({
  identity_id: column.text,
  name: column.text,
  definition_json: column.text,
  version: column.integer,
  created_at: column.text,
  updated_at: column.text,
});

const routine_protocol_sessions = versionedTable({
  identity_id: column.text,
  protocol_id: column.text,
  protocol_version: column.integer,
  status: column.text,
  snapshot_json: column.text,
  termination_reason: column.text,
  ended_at: column.text,
  version: column.integer,
  created_at: column.text,
  updated_at: column.text,
});

// ──────────────────────────────────────────────
// Notification
// ──────────────────────────────────────────────

const notifications = versionedTable({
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

const notification_delivery_decisions = new Table({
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
const notification_dispatch_outbox = new Table({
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

// Dormant Routine local-v2 tables; activation belongs to the local storage adapter.
const routine_local_notifications = new Table(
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

const routine_local_notification_delivery_decisions = new Table(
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

const routine_local_notification_dispatch_outbox = new Table(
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

// Dormant requested queue for the explicit Routine local notification scope.
// Keep the shared durable envelope fields so the existing worker can consume it
// through a fixed table mapping without uploading device delivery work.
const routine_local_notification_requested_outbox = new Table(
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

// Durable desktop transport delivery receipts / acknowledgments
const desktop_delivery_acks = new Table(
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

const routine_local_desktop_delivery_acks = new Table(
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

/**
 * Local-only durable operation receipts for Goal mutations (completion / archive).
 * Persisted in SQLite to guarantee idempotency across process restarts.
 */
const goal_operation_receipts = new Table(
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

const notification_desktop_sync_receipts = new Table(
  { identity_id: column.text, request_id: column.text, state: column.text },
  { localOnly: true, indexes: { identity_request: ['identity_id', 'request_id'] } },
);

const notification_desktop_interactions = new Table(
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

const notification_sync_events = new Table(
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

const profile_import_sync_receipts = new Table(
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
const profile_import_local_intents = new Table(
  { encrypted_intent: column.text },
  { localOnly: true },
);

const profile_import_account_revisions = new Table({
  revision: column.integer,
  coverage_version: column.integer,
});

const profile_import_owner_presence = new Table(
  {
    identity_id: column.text,
    owner: column.text,
    coverage_version: column.integer,
    present: column.integer,
  },
  { indexes: { identity_owner: ['identity_id', 'owner'] } },
);

const notification_desktop_cutovers = new Table({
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

const goal_reminder_consumptions = new Table(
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

const task_reminder_consumptions = new Table(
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

const notification_interactions = new Table({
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

const notification_preferences = versionedTable({
  identity_id: column.text,
  global_channels: column.text, // JSON Partial<Record<channel, boolean>>
  workflow_overrides: column.text, // JSON workflowKey -> channel overrides
  quiet_hours: column.text, // Product-Time aware JSON QuietHours
  version: column.integer,
  created_at: column.text,
  updated_at: column.text,
  deleted_at: column.text,
});

// ──────────────────────────────────────────────
// AI
// ──────────────────────────────────────────────

const ai_conversations = versionedTable({
  identity_id: column.text,
  name: column.text,
  status: column.text,
  version: column.integer,
  created_at: column.text,
  updated_at: column.text,
  deleted_at: column.text,
});

/**
 * Owner-scoped Attention projection for the native Agent runtime.
 *
 * The row is device-local truth: the API has no Prisma mapping for it and no
 * sync rule downloads it. A synced declaration made every Assistant run queue
 * an upload the API could never accept, which wedged the whole upload queue
 * behind an unrelated business edit.
 */
const ai_conversation_attention = new Table(
  {
    identity_id: column.text,
    runtime_kind: column.text,
    conversation_id: column.text,
    run_id: column.text,
    run_sequence: column.integer,
    state: column.text,
    revision: column.integer,
    seen_revision: column.integer,
    run_started_at: column.integer,
    updated_at: column.integer,
  },
  { localOnly: true },
);

// Profile-local committed Attention projection and replay log; never sync transport cursors.
const ai_conversation_event_metadata = new Table({ epoch: column.text }, { localOnly: true });
const ai_conversation_event_heads = new Table(
  {
    identity_id: column.text,
    sequence: column.integer,
    pruned_through: column.integer,
    last_pruned_at: column.integer,
  },
  { localOnly: true },
);
const ai_conversation_event_states = new Table(
  {
    identity_id: column.text,
    conversation_id: column.text,
    resource_version: column.integer,
    payload_json: column.text,
    source_json: column.text,
    deleted: column.integer,
  },
  { localOnly: true },
);
const ai_conversation_event_log = new Table(
  {
    identity_id: column.text,
    sequence: column.integer,
    resource_version: column.integer,
    payload_json: column.text,
    deleted: column.integer,
    captured_at: column.integer,
  },
  { localOnly: true },
);

const ai_attention_event_metadata = new Table({ epoch: column.text }, { localOnly: true });
const ai_attention_event_heads = new Table(
  {
    identity_id: column.text,
    sequence: column.integer,
    pruned_through: column.integer,
    last_pruned_at: column.integer,
  },
  { localOnly: true },
);
const ai_attention_event_states = new Table(
  {
    identity_id: column.text,
    runtime_kind: column.text,
    conversation_id: column.text,
    owner_row_id: column.text,
    resource_version: column.integer,
    source_state: column.text,
    source_revision: column.integer,
    seen_revision: column.integer,
    run_id: column.text,
    updated_at: column.integer,
    expires_at: column.integer,
    expired: column.integer,
    deleted: column.integer,
    payload_json: column.text,
  },
  { localOnly: true },
);
const ai_attention_event_log = new Table(
  {
    identity_id: column.text,
    sequence: column.integer,
    resource_version: column.integer,
    payload_json: column.text,
    deleted: column.integer,
    captured_at: column.integer,
  },
  { localOnly: true },
);

const ai_execution_records = new Table({
  identity_id: column.text,
  operation: column.text,
  outcome: column.text,
  conversation_id: column.text,
  run_id: column.text,
  request_id: column.text,
  trace_id: column.text,
  agent_instance_id: column.text,
  provider_connection_id: column.text,
  model_id: column.text,
  error_category: column.text,
  safe_error: column.text,
  estimated_cost_usd: column.real,
  token_usage: column.text,
  latency_ms: column.integer,
  created_at: column.text,
  completed_at: column.text,
});

/**
 * Desktop provider connections are host-local while credentials are host-local.
 * Syncing an opaque credentialRef without the corresponding SecretVault entry
 * would create a dangling cross-host connection, so cross-device provider
 * connection sync stays disabled until an explicit credential-sync policy exists.
 */
const ai_provider_configs = new Table(
  {
    identity_id: column.text,
    name: column.text,
    provider_definition_id: column.text,
    base_url: column.text,
    credential_ref: column.text,
    default_model: column.text,
    available_models: column.text, // JSON
    is_active: column.integer, // boolean
    is_default: column.integer, // boolean
    priority: column.integer,
    version: column.integer,
    created_at: column.text,
    updated_at: column.text,
    deleted_at: column.text,
  },
  { localOnly: true },
);

/**
 * Desktop-only Provider onboarding state. The session carries only an opaque
 * credential reference; encrypted material lives in the separate local-only
 * SecretVault table and never enters the PowerSync upload queue. The final
 * Provider write consumes this row in the same SQLite transaction.
 */
const ai_provider_onboarding_sessions = new Table(
  {
    identity_id: column.text,
    catalog_id: column.text,
    base_url: column.text,
    target_provider_id: column.text,
    credential_ref: column.text,
    credential_status: column.text,
    discovery_status: column.text,
    models_json: column.text,
    verified_model_ids_json: column.text,
    expires_at: column.integer,
    consumed_at: column.integer,
    created_at: column.integer,
    updated_at: column.integer,
  },
  { localOnly: true },
);

/**
 * Desktop SecretVault storage. The table is localOnly by construction: its
 * encrypted values never enter the PowerSync upload queue or sync rules.
 */
const ai_provider_secrets = new Table(
  {
    identity_id: column.text,
    encrypted_value: column.text,
    expires_at: column.integer,
    revoked_at: column.integer,
    created_at: column.integer,
    updated_at: column.integer,
  },
  { localOnly: true },
);

/**
 * Device-local rebuildable AI index over the active knowledge source.
 * It is deliberately not synced: Web/API use the Prisma index table while
 * Desktop rebuilds this cache from the Local Vault.
 */
const ai_knowledge_index_entries_local = new Table(
  {
    identity_id: column.text,
    repository_id: column.text,
    knowledge_space_id: column.text,
    knowledge_document_id: column.text,
    source_path: column.text,
    title: column.text,
    mime_type: column.text,
    source_content_hash: column.text,
    source_version: column.text,
    status: column.text,
    summary: column.text,
    keywords_json: column.text,
    embedding_json: column.text,
    chunks_json: column.text,
    metadata_json: column.text,
    error: column.text,
    indexed_at: column.integer,
    last_requested_at: column.integer,
  },
  { localOnly: true },
);

function agentDraftTable() {
  return new Table(
    {
      identity_id: column.text,
      connection_id: column.text,
      idempotency_key: column.text,
      revision: column.integer,
      status: column.text,
      input_json: column.text,
    },
    {
      localOnly: true,
      indexes: { owner_key: ['identity_id', 'connection_id', 'idempotency_key'] },
    },
  );
}

const task_agent_drafts = agentDraftTable();
const goal_agent_drafts = agentDraftTable();

const task_agent_mutation_receipts = new Table(
  {
    identity_id: column.text,
    connection_id: column.text,
    capability: column.text,
    idempotency_key: column.text,
    input_digest: column.text,
    result_json: column.text,
    created_at: column.text,
  },
  { localOnly: true },
);

const routine_agent_mutation_receipts = new Table(
  {
    identity_id: column.text,
    connection_id: column.text,
    capability: column.text,
    idempotency_key: column.text,
    input_digest: column.text,
    result_json: column.text,
    created_at: column.text,
  },
  { localOnly: true },
);

// Desktop-local goal-progress dispatch queue. The desktop owns its own
// dispatcher and the server owns the Prisma outbox (keyed by event_id), so this
// table must never enter the upload surface: uploading it produced a generic
// upsert by `id` against a model without that column and blocked every batch.
const task_goal_outbox = new Table(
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

// ──────────────────────────────────────────────
// Schema Export
// ──────────────────────────────────────────────

// Per-connection import ledger handles delayed PowerSync hydration without resurrecting removed bindings.
const ai_agent_model_service_migrations = new Table(
  { identity_id: column.text, connection_id: column.text },
  { localOnly: true },
);

// Immutable UUID-to-instance mapping only; native config remains in LocalAgentRepository.
const ai_agent_native_mappings = new Table(
  {
    identity_id: column.text,
    connection_id: column.text,
    instance_id: column.text,
  },
  { localOnly: true },
);

// Unified Agent instance registry is Profile-local; no credentials or checkpoints are stored.
const ai_agent_instances = new Table(
  { identity_id: column.text, record_json: column.text },
  { localOnly: true },
);
const ai_agent_conversation_bindings = new Table(
  {
    identity_id: column.text,
    conversation_id: column.text,
    instance_id: column.text,
    provider_id: column.text,
    model_id: column.text,
  },
  { localOnly: true },
);
const ai_agent_instance_bindings = new Table(
  {
    identity_id: column.text,
    instance_id: column.text,
    connection_id: column.text,
    record_json: column.text,
  },
  { localOnly: true },
);

// Desktop Agent records are device/Profile-local. They are not native checkpoints.
const ai_local_agent_connections = new Table(
  { identity_id: column.text, record_json: column.text },
  { localOnly: true },
);
const ai_local_conversations = new Table(
  { identity_id: column.text, record_json: column.text },
  { localOnly: true },
);
const ai_local_conversation_items = new Table(
  {
    identity_id: column.text,
    conversation_id: column.text,
    created_at: column.integer,
    record_json: column.text,
  },
  { localOnly: true },
);
// External MCP client records: name, write scopes, lifecycle and the token
// hash. The bearer token itself never reaches persistence.
const ai_local_mcp_clients = new Table(
  { identity_id: column.text, record_json: column.text },
  { localOnly: true },
);
// Local MCP tool-call audit. Mirrors GatewayAuditEvent plus the local
// connection/origin context; never stores tool arguments or results.
const ai_local_gateway_audit = new Table(
  {
    identity_id: column.text,
    at: column.integer,
    record_json: column.text,
  },
  { localOnly: true },
);

const plugin_installations = new Table({ metadata: column.text }, { localOnly: true });
const plugin_datasets = new Table(
  { plugin_id: column.text, metadata: column.text },
  { localOnly: true },
);
const plugin_grants = new Table(
  { plugin_id: column.text, metadata: column.text },
  { localOnly: true },
);
const plugin_audit = new Table(
  { plugin_id: column.text, action: column.text, created_at: column.integer },
  { localOnly: true },
);

export const PowerSyncAppSchema = new Schema({
  plugin_installations,
  plugin_datasets,
  plugin_grants,
  plugin_audit,
  // Account
  accounts,
  account_profile_sync_outbox,
  account_profile_sync_snapshot,
  account_profile_avatar_sync,
  account_closure_requested,
  user_preference_records,
  // Goal
  goals,
  goal_local_reminder_plans,
  goal_local_reminder_cutovers,
  key_results,
  goal_records,
  goal_contribution_retractions,
  goal_reviews,
  key_result_weight_snapshots,
  goal_operation_receipts,
  labels,
  goal_labels,
  task_labels,
  relations,
  // Task
  task_plans,
  task_occurrences,
  task_plan_history,
  task_local_reminder_plans,
  task_local_reminder_cutovers,
  task_agent_mutation_receipts,
  task_agent_drafts,
  goal_agent_drafts,
  // Schedule
  schedules,
  scheduling_reconcile_operations,
  scheduled_invocations,
  invocation_attempts,
  schedule_domain_event_outbox,
  // Reminder
  routine_definitions,
  routine_preferences,
  routine_profiles,
  routine_profile_memberships,
  routine_local_occurrences,
  routine_local_runtime_state,
  routine_occurrences,
  routine_interactions,
  routine_temporary_overrides,
  routine_protocol_definitions,
  routine_protocol_sessions,
  routine_agent_mutation_receipts,
  // Notification
  routine_local_notification_requested_outbox,
  routine_local_notifications,
  routine_local_notification_delivery_decisions,
  routine_local_notification_dispatch_outbox,
  notifications,
  notification_delivery_decisions,
  notification_dispatch_outbox,
  desktop_delivery_acks,
  routine_local_desktop_delivery_acks,
  notification_interactions,
  notification_sync_events,
  notification_desktop_cutovers,
  profile_import_owner_presence,
  profile_import_account_revisions,
  profile_import_sync_receipts,
  profile_import_local_intents,
  task_reminder_consumptions,
  goal_reminder_consumptions,
  notification_desktop_sync_receipts,
  notification_desktop_interactions,
  notification_preferences,
  // AI
  ai_conversations,
  ai_agent_model_service_migrations,
  ai_agent_native_mappings,
  ai_agent_instances,
  ai_agent_instance_bindings,
  ai_agent_conversation_bindings,
  ai_local_agent_connections,
  ai_local_conversations,
  ai_local_conversation_items,
  ai_local_mcp_clients,
  ai_local_gateway_audit,
  ai_conversation_attention,
  ai_conversation_event_metadata,
  ai_conversation_event_heads,
  ai_conversation_event_states,
  ai_conversation_event_log,
  ai_attention_event_metadata,
  ai_attention_event_heads,
  ai_attention_event_states,
  ai_attention_event_log,
  ai_execution_records,
  ai_provider_configs,
  ai_provider_onboarding_sessions,
  ai_provider_secrets,
  ai_knowledge_index_entries_local,
  task_goal_outbox,
});

export type PowerSyncDatabase = InstanceType<typeof Schema>;

/**
 * Synced tables whose row carries an authoritative aggregate `version`.
 *
 * The API uplink guard rejects a stale write to one of these tables with a
 * `409 row_version_conflict` (ADR-125), and the Desktop conflict recovery
 * must accept exactly the same set. A conflict for a table outside this set
 * cannot be resolved by the client, so the two surfaces derive their list
 * from this single declaration instead of copying it by hand.
 */
export const POWERSYNC_VERSION_GUARDED_TABLES = [
  'goals',
  'task_plans',
  'task_occurrences',
  'schedules',
  'routine_definitions',
  'routine_preferences',
  'routine_profiles',
  'routine_profile_memberships',
  'routine_temporary_overrides',
  'ai_conversations',
  'routine_protocol_definitions',
  'routine_protocol_sessions',
  'notifications',
  'notification_preferences',
  'scheduled_invocations',
] as const;

export type PowerSyncVersionGuardedTable = (typeof POWERSYNC_VERSION_GUARDED_TABLES)[number];

/**
 * Semantic kind for a PowerSync `TEXT` temporal column.
 * PowerSync 文本时间列的语义类型。
 *
 * - `'instant'`: UTC instant serialized as ISO-8601 with explicit timezone (`Z` / offset).
 * - `'ymd'`: Timezone-free calendar date (`YYYY-MM-DD`).
 */
export type PowerSyncTimeFieldSemantic = 'instant' | 'ymd';

/**
 * Authoritative map of PowerSync `TEXT` temporal columns to their product time semantics.
 * Consumers (`apps/api`, persistence adapters, and governance checks) must read semantics
 * from this contract instead of inferring from column name suffixes.
 *
 * PowerSync 文本时间列到时间语义的唯一声明源。
 */
export const POWERSYNC_TIME_FIELDS_BY_TABLE = {
  accounts: {
    created_at: 'instant',
    updated_at: 'instant',
    closed_at: 'instant',
  },
  user_preference_records: {
    created_at: 'instant',
    updated_at: 'instant',
  },
  goals: {
    start_date: 'ymd',
    target_end_date: 'ymd',
    completed_at: 'instant',
    archived_at: 'instant',
    created_at: 'instant',
    updated_at: 'instant',
    deleted_at: 'instant',
  },
  key_results: {
    target_end_date: 'ymd',
    created_at: 'instant',
    updated_at: 'instant',
  },
  goal_records: {
    recorded_at: 'instant',
    retracted_at: 'instant',
    created_at: 'instant',
    updated_at: 'instant',
  },
  goal_contribution_retractions: {
    retracted_at: 'instant',
    created_at: 'instant',
    updated_at: 'instant',
  },
  goal_reviews: {
    reviewed_at: 'instant',
    created_at: 'instant',
    updated_at: 'instant',
  },
  key_result_weight_snapshots: {
    snapshot_time: 'instant',
    created_at: 'instant',
  },
  goal_operation_receipts: {
    created_at: 'instant',
  },
  labels: {
    created_at: 'instant',
    updated_at: 'instant',
  },
  relations: {
    created_at: 'instant',
    updated_at: 'instant',
  },
  task_plans: {
    closed_at: 'instant',
    archived_at: 'instant',
    created_at: 'instant',
    updated_at: 'instant',
    deleted_at: 'instant',
  },
  task_occurrences: {
    schedule_date: 'ymd',
    actual_start_at: 'instant',
    created_at: 'instant',
    updated_at: 'instant',
    deleted_at: 'instant',
  },
  task_plan_history: {
    created_at: 'instant',
  },
  task_agent_mutation_receipts: {
    created_at: 'instant',
  },
  schedules: {
    timed_start: 'instant',
    timed_end: 'instant',
    all_day_start: 'ymd',
    all_day_end: 'ymd',
    created_at: 'instant',
    updated_at: 'instant',
  },
  scheduling_reconcile_operations: {
    started_at: 'instant',
    finished_at: 'instant',
    created_at: 'instant',
  },
  scheduled_invocations: {
    run_at: 'instant',
    next_attempt_at: 'instant',
    claim_expires_at: 'instant',
    created_at: 'instant',
    updated_at: 'instant',
  },
  invocation_attempts: {
    started_at: 'instant',
    finished_at: 'instant',
    created_at: 'instant',
  },
  schedule_domain_event_outbox: {
    claimed_at: 'instant',
    next_attempt_at: 'instant',
    published_at: 'instant',
    created_at: 'instant',
    updated_at: 'instant',
  },
  routine_definitions: {
    activated_at: 'instant',
    created_at: 'instant',
    updated_at: 'instant',
  },
  routine_preferences: {
    created_at: 'instant',
    updated_at: 'instant',
  },
  routine_profiles: {
    created_at: 'instant',
    updated_at: 'instant',
  },
  routine_profile_memberships: {
    created_at: 'instant',
    updated_at: 'instant',
  },
  routine_local_occurrences: {
    scheduled_for: 'instant',
    became_due_at: 'instant',
    resolved_at: 'instant',
    created_at: 'instant',
    updated_at: 'instant',
  },
  routine_local_runtime_state: {
    updated_at: 'instant',
  },
  routine_occurrences: {
    scheduled_for: 'instant',
    became_due_at: 'instant',
    resolved_at: 'instant',
    lease_expires_at: 'instant',
    next_retry_at: 'instant',
    dead_letter_at: 'instant',
    next_occurrence_at: 'instant',
    created_at: 'instant',
    updated_at: 'instant',
    finished_at: 'instant',
  },
  routine_interactions: {
    acted_at: 'instant',
    created_at: 'instant',
  },
  routine_temporary_overrides: {
    created_at: 'instant',
    updated_at: 'instant',
  },
  routine_protocol_definitions: {
    created_at: 'instant',
    updated_at: 'instant',
  },
  routine_protocol_sessions: {
    ended_at: 'instant',
    created_at: 'instant',
    updated_at: 'instant',
  },
  routine_agent_mutation_receipts: {
    created_at: 'instant',
  },
  routine_local_notification_requested_outbox: {
    lease_expires_at: 'instant',
    last_heartbeat_at: 'instant',
    next_retry_at: 'instant',
    created_at: 'instant',
    updated_at: 'instant',
    dispatched_at: 'instant',
  },
  routine_local_notifications: {
    read_at: 'instant',
    expires_at: 'instant',
    created_at: 'instant',
    updated_at: 'instant',
    deleted_at: 'instant',
    archived_at: 'instant',
  },
  routine_local_notification_delivery_decisions: {
    retry_at: 'instant',
    created_at: 'instant',
    updated_at: 'instant',
  },
  routine_local_notification_dispatch_outbox: {
    lease_expires_at: 'instant',
    last_heartbeat_at: 'instant',
    next_retry_at: 'instant',
    dead_letter_at: 'instant',
    created_at: 'instant',
    updated_at: 'instant',
    finished_at: 'instant',
  },
  notifications: {
    read_at: 'instant',
    expires_at: 'instant',
    created_at: 'instant',
    updated_at: 'instant',
    deleted_at: 'instant',
    archived_at: 'instant',
  },
  notification_delivery_decisions: {
    retry_at: 'instant',
    created_at: 'instant',
    updated_at: 'instant',
  },
  notification_dispatch_outbox: {
    lease_expires_at: 'instant',
    last_heartbeat_at: 'instant',
    next_retry_at: 'instant',
    dead_letter_at: 'instant',
    created_at: 'instant',
    updated_at: 'instant',
    finished_at: 'instant',
  },
  desktop_delivery_acks: {
    created_at: 'instant',
    updated_at: 'instant',
  },
  routine_local_desktop_delivery_acks: {
    created_at: 'instant',
    updated_at: 'instant',
  },
  notification_interactions: {
    occurred_at: 'instant',
  },
  notification_sync_events: {
    created_at: 'instant',
  },
  notification_desktop_cutovers: {
    task_reminder_cutover_at: 'instant',
    goal_reminder_cutover_at: 'instant',
  },
  notification_desktop_interactions: {
    occurred_at: 'instant',
  },
  notification_preferences: {
    created_at: 'instant',
    updated_at: 'instant',
    deleted_at: 'instant',
  },
  ai_conversations: {
    created_at: 'instant',
    updated_at: 'instant',
    deleted_at: 'instant',
  },
  ai_execution_records: {
    created_at: 'instant',
    completed_at: 'instant',
  },
  ai_provider_configs: {
    created_at: 'instant',
    updated_at: 'instant',
    deleted_at: 'instant',
  },
  task_goal_outbox: {
    available_at: 'instant',
    dispatched_at: 'instant',
    created_at: 'instant',
    updated_at: 'instant',
  },
} as const satisfies Record<string, Record<string, PowerSyncTimeFieldSemantic>>;
