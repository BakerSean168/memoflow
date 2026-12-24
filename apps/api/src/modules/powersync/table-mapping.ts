/**
 * PowerSync table-to-Prisma mapping
 *
 * Maps PowerSync CRUD operation table names (SQL table names from sync rules)
 * to Prisma model delegates, and identifies which tables have an `identity_id`
 * column for automatic user-scoping on write operations.
 */

/**
 * Tables that have an `identity_id` column (mapped to `identityId` in Prisma).
 * Used to automatically inject the authenticated user's identity on write operations.
 *
 * NOTE: `accounts` is NOT included — its `id` IS the identity, not a foreign key.
 */
export const IDENTITY_ID_TABLES = new Set([
  'user_preference_records',
  'goals',
  'key_results',
  'goal_records',
  'goal_contribution_retractions',
  'goal_reviews',
  'key_result_weight_snapshots',
  'relations',
  'task_plans',
  'task_occurrences',
  'task_plan_history',
  'schedules',
  'scheduled_invocations',
  'invocation_attempts',
  'routine_definitions',
  'routine_preferences',
  'routine_profiles',
  'routine_profile_memberships',
  'routine_interactions',
  'routine_temporary_overrides',
  'routine_occurrences',
  'routine_local_occurrences',
  'routine_local_runtime_state',
  'routine_protocol_definitions',
  'routine_protocol_sessions',
  'labels',
  'notifications',
  'notification_delivery_decisions',
  'notification_dispatch_outbox',
  'notification_preferences',
  'notification_interactions',
  'ai_execution_records',
  'ai_permission_settings',
  'ai_permission_rules',
  'ai_permission_audit',
]);

export const TABLE_TO_MODEL: Record<string, string> = {
  accounts: 'account',
  user_preference_records: 'userPreferenceRecord',
  goals: 'goal',
  key_results: 'keyResult',
  goal_records: 'goalRecord',
  goal_contribution_retractions: 'goalContributionRetraction',
  goal_reviews: 'goalReview',
  key_result_weight_snapshots: 'keyResultWeightSnapshot',
  relations: 'relation',
  task_plans: 'taskPlan',
  task_occurrences: 'taskOccurrence',
  task_plan_history: 'taskPlanHistory',
  schedules: 'schedule',
  scheduled_invocations: 'scheduledInvocation',
  invocation_attempts: 'invocationAttempt',
  routine_definitions: 'routineDefinition',
  routine_preferences: 'routinePreference',
  routine_profiles: 'routineProfile',
  routine_protocol_definitions: 'routineProtocolDefinition',
  routine_protocol_sessions: 'routineProtocolSession',
  routine_occurrences: 'routineOccurrence',
  routine_local_occurrences: 'routineLocalOccurrence',
  routine_local_runtime_state: 'routineLocalRuntimeState',
  routine_interactions: 'routineInteraction',
  labels: 'label',
  notifications: 'notification',
  notification_delivery_decisions: 'notificationDeliveryDecisionRecord',
  notification_dispatch_outbox: 'notificationDispatchOutbox',
  notification_preferences: 'notificationPreference',
  notification_interactions: 'notificationInteraction',
  ai_execution_records: 'aiExecutionRecord',
  ai_permission_settings: 'aiPermissionSetting',
  ai_permission_rules: 'aiPermissionRule',
  ai_permission_audit: 'aiPermissionAudit',
};

export interface CrudDelegate {
  upsert(args: {
    where: { id: string };
    create: Record<string, unknown>;
    update: Record<string, unknown>;
  }): Promise<unknown>;
  /**
   * Natural-key convergence lookup AND row-version/natural-key guard lookups
   * share the generic `findFirst` shape. `select` is optional: callers that
   * narrow columns (`select: { id: true }`, `select: { updatedAt: true }`) and
   * callers that read the whole row are both typed here, so no call site needs
   * an `as unknown as` cast (Issue #1893).
   */
  findFirst?(args: {
    where: Record<string, unknown>;
    select?: Record<string, true>;
  }): Promise<Record<string, unknown> | null>;
  update(args: { where: Record<string, unknown>; data: Record<string, unknown> }): Promise<unknown>;
  /**
   * Tenant-scoped bulk writes used by the generic PUT/PATCH paths. The Prisma
   * delegate exposes them per model; optional here because a structural
   * delegate (or test double) may omit them.
   */
  createMany?(args: {
    data: Record<string, unknown>;
    skipDuplicates?: true;
  }): Promise<{ count: number }>;
  updateMany?(args: {
    where: Record<string, unknown>;
    data: Record<string, unknown>;
  }): Promise<{ count?: number } | unknown>;
  deleteMany(args: { where: Record<string, unknown> }): Promise<unknown>;
}

export interface CrudDelegateContainer {
  [modelName: string]: unknown;
}

function isCrudDelegate(value: unknown): value is CrudDelegate {
  return (
    typeof value === 'object' &&
    value !== null &&
    'upsert' in value &&
    'update' in value &&
    'deleteMany' in value
  );
}

/**
 * Maps a PowerSync SQL table name to the corresponding Prisma model delegate.
 * Returns null if the table name is unknown or the model doesn't exist on the client.
 */
export function getPrismaDelegate(
  db: CrudDelegateContainer,
  tableName: string,
): CrudDelegate | null {
  const modelName = TABLE_TO_MODEL[tableName];
  if (!modelName || !(modelName in db)) {
    return null;
  }

  const delegate = db[modelName];
  return isCrudDelegate(delegate) ? delegate : null;
}
