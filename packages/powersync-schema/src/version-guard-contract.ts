// ──────────────────────────────────────────────
// Version-guarded table contract (ADR-125)
// ──────────────────────────────────────────────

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
