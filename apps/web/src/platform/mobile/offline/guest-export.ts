/**
 * Read-only guest database exporter (#1689 / #1690 E2-b).
 *
 * Strictly read-only: NEVER calls `execute`, `writeTransaction`, `DELETE`,
 * `UPDATE` or `connect` on the guest SQLite database. Never touches auth
 * tokens, pairing credentials, PowerSync internal tables (`ps_*`) or sync
 * cursors.
 *
 * Tables are classified explicitly into:
 * 1. `GUEST_MERGE_COPY_TABLES`: safely append-copyable business tables in
 *    topological parent -> child order with declared foreign-key remapping.
 * 2. `GUEST_MERGE_UNSUPPORTED_TABLES`: user-facing tables that cannot be safely
 *    blind-appended (singletons, polymorphic relations, execution leases, local
 *    AI history); scanned read-only and reported as `pendingItems` so the UI
 *    never claims full success when they contain rows.
 * 3. Everything else (PowerSync internals, tokens, receipts, outboxes, cutovers,
 *    plugin host internals, secret tables) is excluded by design.
 */
import type {
  MobileGuestMergeCategoryCounts,
  MobileGuestMergePendingItem,
  MobileGuestMergeSummary,
} from '@memoflow/app-vue/web-core';
import { GUEST_IDENTITY_PREFIX, type GuestProfile } from '../guest-profile';
import { mobileDatabaseFilename } from './db-filename';

export interface ReadOnlySqlDatabase {
  getAll<T>(sql: string, parameters?: unknown[]): Promise<T[]>;
}

export interface GuestMergeForeignKeySpec {
  readonly column: string;
  readonly targetTable: string;
  readonly required: boolean;
}

export interface GuestMergeTableSpec {
  readonly table: string;
  readonly category: keyof MobileGuestMergeCategoryCounts | 'links' | 'interactions';
  readonly summaryKey?: keyof MobileGuestMergeCategoryCounts;
  readonly softDeleteColumn?: 'deleted_at';
  readonly versioned?: boolean;
  readonly remapIdempotencyKey?: boolean;
  readonly foreignKeys: readonly GuestMergeForeignKeySpec[];
  readonly columns: readonly string[];
}

/**
 * Topological parent -> child order for safe append copy.
 * `goal_records` runs after `task_plans` / `task_occurrences` so task-sourced
 * contributions can remap `source_id` when present.
 */
export const GUEST_MERGE_COPY_TABLES: readonly GuestMergeTableSpec[] = [
  {
    table: 'labels',
    category: 'labels',
    summaryKey: 'labels',
    foreignKeys: [],
    columns: ['identity_id', 'name', 'normalized_name', 'color', 'created_at', 'updated_at'],
  },
  {
    table: 'goals',
    category: 'goals',
    summaryKey: 'goals',
    softDeleteColumn: 'deleted_at',
    versioned: true,
    foreignKeys: [],
    columns: [
      'identity_id',
      'name',
      'summary',
      'description',
      'status',
      'start_kind',
      'start_date',
      'target_kind',
      'target_end_date',
      'completed_at',
      'archived_at',
      'sort_order',
      'reminder_config',
      'version',
      'created_at',
      'updated_at',
      'deleted_at',
    ],
  },
  {
    table: 'key_results',
    category: 'keyResults',
    summaryKey: 'keyResults',
    foreignKeys: [{ column: 'goal_id', targetTable: 'goals', required: true }],
    columns: [
      'identity_id',
      'goal_id',
      'title',
      'description',
      'aggregation_method',
      'initial_value',
      'tracking_base_value',
      'target_value',
      'current_value',
      'target_kind',
      'target_end_date',
      'unit',
      'weight',
      'order',
      'created_at',
      'updated_at',
    ],
  },
  {
    table: 'task_plans',
    category: 'tasks',
    summaryKey: 'tasks',
    softDeleteColumn: 'deleted_at',
    versioned: true,
    foreignKeys: [
      { column: 'goal_id', targetTable: 'goals', required: false },
      { column: 'key_result_id', targetTable: 'key_results', required: false },
    ],
    columns: [
      'identity_id',
      'name',
      'description',
      'status',
      'outcome',
      'completion_policy',
      'closed_at',
      'archived_at',
      'abandoned_reason',
      'importance',
      'schedule',
      'reminder_config',
      'goal_id',
      'key_result_id',
      'goal_progress_mode',
      'goal_suggested_value',
      'goal_record_value',
      'goal_progress_trigger',
      'checklist',
      'version',
      'created_at',
      'updated_at',
      'deleted_at',
    ],
  },
  {
    table: 'task_occurrences',
    category: 'taskOccurrences',
    summaryKey: 'taskOccurrences',
    softDeleteColumn: 'deleted_at',
    versioned: true,
    foreignKeys: [{ column: 'plan_id', targetTable: 'task_plans', required: true }],
    columns: [
      'plan_id',
      'identity_id',
      'occurrence_key',
      'schedule_date',
      'schedule_timing',
      'importance_snapshot',
      'status',
      'actual_start_at',
      'result',
      'checklist_state',
      'version',
      'created_at',
      'updated_at',
      'deleted_at',
    ],
  },
  {
    table: 'goal_records',
    category: 'goalRecords',
    summaryKey: 'goalRecords',
    foreignKeys: [
      { column: 'goal_id', targetTable: 'goals', required: true },
      { column: 'key_result_id', targetTable: 'key_results', required: false },
    ],
    columns: [
      'authorship',
      'identity_id',
      'goal_id',
      'key_result_id',
      'value',
      'note',
      'source_type',
      'source_id',
      'source_version',
      'retracted_at',
      'recorded_at',
      'created_at',
      'updated_at',
    ],
  },
  {
    table: 'goal_reviews',
    category: 'goalReviews',
    summaryKey: 'goalReviews',
    foreignKeys: [{ column: 'goal_id', targetTable: 'goals', required: true }],
    columns: [
      'identity_id',
      'goal_id',
      'reflection',
      'challenges',
      'adjustments',
      'system_context',
      'reviewed_at',
      'created_at',
      'updated_at',
    ],
  },
  {
    table: 'goal_labels',
    category: 'links',
    foreignKeys: [
      { column: 'goal_id', targetTable: 'goals', required: true },
      { column: 'label_id', targetTable: 'labels', required: true },
    ],
    columns: ['identity_id', 'goal_id', 'label_id'],
  },
  {
    table: 'task_labels',
    category: 'links',
    foreignKeys: [
      { column: 'task_plan_id', targetTable: 'task_plans', required: true },
      { column: 'label_id', targetTable: 'labels', required: true },
    ],
    columns: ['identity_id', 'task_plan_id', 'label_id'],
  },
  {
    table: 'schedules',
    category: 'schedules',
    summaryKey: 'schedules',
    versioned: true,
    foreignKeys: [],
    columns: [
      'identity_id',
      'title',
      'description',
      'range_kind',
      'timed_start',
      'timed_end',
      'all_day_start',
      'all_day_end',
      'location',
      'attendees',
      'version',
      'created_at',
      'updated_at',
    ],
  },
  {
    table: 'routine_definitions',
    category: 'routines',
    summaryKey: 'routines',
    versioned: true,
    foreignKeys: [],
    columns: [
      'identity_id',
      'name',
      'description',
      'enabled',
      'trigger_json',
      'activated_at',
      'version',
      'created_at',
      'updated_at',
    ],
  },
  {
    table: 'routine_profiles',
    category: 'routineProfiles',
    summaryKey: 'routineProfiles',
    versioned: true,
    foreignKeys: [],
    columns: [
      'identity_id',
      'name',
      'description',
      'enabled',
      'version',
      'created_at',
      'updated_at',
    ],
  },
  {
    table: 'routine_profile_memberships',
    category: 'links',
    versioned: true,
    foreignKeys: [
      { column: 'profile_id', targetTable: 'routine_profiles', required: true },
      { column: 'routine_id', targetTable: 'routine_definitions', required: true },
    ],
    columns: [
      'identity_id',
      'profile_id',
      'routine_id',
      'enabled',
      'version',
      'created_at',
      'updated_at',
    ],
  },
  {
    table: 'routine_temporary_overrides',
    category: 'links',
    versioned: true,
    foreignKeys: [{ column: 'routine_id', targetTable: 'routine_definitions', required: true }],
    columns: ['identity_id', 'routine_id', 'override_json', 'version', 'created_at', 'updated_at'],
  },
  {
    table: 'notifications',
    category: 'notifications',
    summaryKey: 'notifications',
    softDeleteColumn: 'deleted_at',
    versioned: true,
    remapIdempotencyKey: true,
    foreignKeys: [],
    columns: [
      'identity_id',
      'type',
      'category',
      'workflow_key',
      'topic',
      'idempotency_key',
      'title',
      'content',
      'importance',
      'urgency',
      'related_entity_type',
      'related_entity_id',
      'metadata',
      'actions',
      'navigation_intent',
      'correlation_id',
      'causation_id',
      'read_at',
      'expires_at',
      'version',
      'created_at',
      'updated_at',
      'deleted_at',
      'archived_at',
      'is_read',
      'desktop_historic',
    ],
  },
  {
    table: 'notification_interactions',
    category: 'interactions',
    remapIdempotencyKey: true,
    foreignKeys: [{ column: 'notification_id', targetTable: 'notifications', required: true }],
    columns: [
      'idempotency_key',
      'identity_id',
      'notification_id',
      'action_key',
      'action_kind',
      'occurred_at',
      'command_receipt_id',
      'outcome',
      'correlation_id',
      'causation_id',
    ],
  },
];

export interface GuestMergeUnsupportedTableSpec {
  readonly table: string;
  readonly category: string;
}

/**
 * User data tables that CANNOT be safely blind-appended. Any non-empty rows are
 * reported in `pendingItems` so the user is never told everything merged.
 */
export const GUEST_MERGE_UNSUPPORTED_TABLES: readonly GuestMergeUnsupportedTableSpec[] = [
  { table: 'user_preference_records', category: 'preferences' },
  { table: 'routine_preferences', category: 'routinePreferences' },
  { table: 'notification_preferences', category: 'notificationPreferences' },
  { table: 'relations', category: 'relations' },
  { table: 'task_plan_history', category: 'taskHistory' },
  { table: 'goal_contribution_retractions', category: 'goalHistory' },
  { table: 'key_result_weight_snapshots', category: 'goalHistory' },
  { table: 'scheduled_invocations', category: 'scheduledInvocations' },
  { table: 'routine_occurrences', category: 'routineRuntime' },
  { table: 'routine_interactions', category: 'routineRuntime' },
  { table: 'routine_protocol_definitions', category: 'routineProtocols' },
  { table: 'routine_protocol_sessions', category: 'routineProtocols' },
  { table: 'notification_delivery_decisions', category: 'notificationHistory' },
  { table: 'notification_dispatch_outbox', category: 'notificationHistory' },
  { table: 'ai_local_conversations', category: 'aiConversations' },
  { table: 'ai_local_conversation_items', category: 'aiConversations' },
];

export type GuestExportRow = Record<string, unknown> & { readonly id: string };

export interface GuestExportSnapshot {
  readonly sourceIdentityId: string;
  readonly tables: Record<string, readonly GuestExportRow[]>;
  readonly summary: MobileGuestMergeSummary;
}

export function quoteSqlIdentifier(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

function assertGuestIdentity(identityId: string): string {
  const trimmed = identityId.trim();
  if (
    !trimmed.startsWith(GUEST_IDENTITY_PREFIX) ||
    trimmed.length <= GUEST_IDENTITY_PREFIX.length
  ) {
    throw new Error('Guest export requires a valid local-guest identity');
  }
  return trimmed;
}

async function listExistingTables(db: ReadOnlySqlDatabase): Promise<Set<string>> {
  const rows = await db.getAll<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type IN ('table', 'view')",
  );
  const names = new Set<string>();
  for (const row of rows) {
    if (typeof row?.name === 'string' && !row.name.startsWith('ps_')) {
      names.add(row.name);
    }
  }
  return names;
}

function isSoftDeleted(row: Record<string, unknown>, column?: 'deleted_at'): boolean {
  if (!column) return false;
  const value = row[column];
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * Read-only scan and export of a guest SQLite database.
 * Never mutates the database or accesses internal `ps_*` tables.
 */
export async function readGuestDatabaseExport(
  db: ReadOnlySqlDatabase,
  sourceIdentityId: string,
): Promise<GuestExportSnapshot> {
  const guestIdentity = assertGuestIdentity(sourceIdentityId);
  const existingTables = await listExistingTables(db);

  const tables: Record<string, GuestExportRow[]> = {};
  const categories: Partial<Record<keyof MobileGuestMergeCategoryCounts, number>> = {};
  let totalCount = 0;

  for (const spec of GUEST_MERGE_COPY_TABLES) {
    if (!existingTables.has(spec.table)) {
      tables[spec.table] = [];
      continue;
    }
    const selectCols = ['id', ...spec.columns].map(quoteSqlIdentifier).join(', ');
    const rows = await db.getAll<GuestExportRow>(
      `SELECT ${selectCols} FROM ${quoteSqlIdentifier(spec.table)} WHERE "identity_id" = ? ORDER BY "id"`,
      [guestIdentity],
    );
    const activeRows = rows.filter(
      (row) =>
        typeof row?.id === 'string' &&
        row.id.length > 0 &&
        !isSoftDeleted(row, spec.softDeleteColumn),
    );
    tables[spec.table] = activeRows;
    if (activeRows.length > 0) {
      totalCount += activeRows.length;
      if (spec.summaryKey) {
        categories[spec.summaryKey] = (categories[spec.summaryKey] ?? 0) + activeRows.length;
      }
    }
  }

  const pendingItems: MobileGuestMergePendingItem[] = [];
  let pendingCount = 0;
  for (const unsupported of GUEST_MERGE_UNSUPPORTED_TABLES) {
    if (!existingTables.has(unsupported.table)) continue;
    const rows = await db.getAll<{ count: number }>(
      `SELECT COUNT(*) AS count FROM ${quoteSqlIdentifier(unsupported.table)} WHERE "identity_id" = ?`,
      [guestIdentity],
    );
    const count = typeof rows[0]?.count === 'number' ? rows[0].count : 0;
    if (count > 0) {
      pendingCount += count;
      pendingItems.push({
        table: unsupported.table,
        category: unsupported.category,
        count,
        reason: 'unsupported_safe_append',
      });
    }
  }

  return {
    sourceIdentityId: guestIdentity,
    tables,
    summary: {
      totalCount,
      categories,
      pendingItems,
      pendingCount,
      hasImportableData: totalCount > 0 || pendingCount > 0,
    },
  };
}

/**
 * Opens the isolated guest SQLite file strictly for read-only export and closes
 * it in a `finally` block. Never connects a sync connector or runs writes.
 */
export async function withGuestReadOnlyDatabase<T>(
  guestProfile: GuestProfile,
  fn: (db: ReadOnlySqlDatabase) => Promise<T>,
): Promise<T> {
  const dbFilename = await mobileDatabaseFilename({
    serverBaseUrl: null,
    profile: guestProfile.profile,
    identityId: guestProfile.identityId,
    guest: true,
  });
  const [{ PowerSyncDatabase }, schemaModule] = await Promise.all([
    import('@powersync/capacitor'),
    import('@memoflow/powersync-schema'),
  ]);
  const db = new PowerSyncDatabase({
    schema: schemaModule.PowerSyncAppSchema,
    database: { dbFilename },
  } as unknown as ConstructorParameters<typeof PowerSyncDatabase>[0]);
  try {
    await db.init();
    const readOnly: ReadOnlySqlDatabase = {
      getAll: <R>(sql: string, parameters?: unknown[]) => db.getAll<R>(sql, parameters),
    };
    return await fn(readOnly);
  } finally {
    await db.close().catch(() => undefined);
  }
}
