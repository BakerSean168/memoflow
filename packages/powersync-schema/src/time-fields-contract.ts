// ──────────────────────────────────────────────
// Temporal column semantics contract
// ──────────────────────────────────────────────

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
