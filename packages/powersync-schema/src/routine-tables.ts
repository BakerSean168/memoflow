// ──────────────────────────────────────────────
// Routine Coach vNext
// ──────────────────────────────────────────────

import { column, Table } from '@powersync/common';
import { versionedTable } from './table-factory';

export const routine_definitions = versionedTable({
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

export const routine_preferences = versionedTable({
  identity_id: column.text,
  global_enabled: column.integer,
  version: column.integer,
  created_at: column.text,
  updated_at: column.text,
});

export const routine_profiles = versionedTable({
  identity_id: column.text,
  name: column.text,
  description: column.text,
  enabled: column.integer,
  version: column.integer,
  created_at: column.text,
  updated_at: column.text,
});

export const routine_profile_memberships = versionedTable(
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

export const routine_local_occurrences = new Table({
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

export const routine_local_runtime_state = new Table({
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

export const routine_occurrences = new Table({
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

export const routine_interactions = new Table({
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

export const routine_temporary_overrides = versionedTable(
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

export const routine_protocol_definitions = versionedTable({
  identity_id: column.text,
  name: column.text,
  definition_json: column.text,
  version: column.integer,
  created_at: column.text,
  updated_at: column.text,
});

export const routine_protocol_sessions = versionedTable({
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

export const routine_agent_mutation_receipts = new Table(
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
